import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import { GoogleGenerativeAI } from "@google/generative-ai";
import mongoose from "mongoose";

import getSessionModel from "./models/ChatSession.js";
import SharedSession from "./models/SharedSession.js";
import initialPrompt from "./history.js";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

mongoose.connect(process.env.MONGO_URI || "mongodb://localhost:27017/chatterbox").then(() => console.log("MongoDB Connected"))
    .catch(err => console.log(err));

const upload = multer();
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

function nowIST() {
    return new Date().toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour12: false
    });
}

function buildParts(userMessage, file) {
    const parts = [];
    parts.push({ text: userMessage });
  

    if (file) {
        parts.push({
            inlineData: {
                data: file.buffer.toString("base64"),
                mimeType: file.mimetype
            }
        });
    }

    return parts;
}


app.get("/sessions/:email", async (req, res) => {
    try {
        const ChatSession = getSessionModel(req.params.email);
        const sessions = await ChatSession.find({
            email: req.params.email,
            isDeleted: false
        }).select("title updatedAt").sort({ updatedAt: -1 });
        res.json(sessions);
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch sessions" });
    }
});

// Get a specific session
app.get("/session/:email/:id", async (req, res) => {
    try {
        const ChatSession = getSessionModel(req.params.email);
        const session = await ChatSession.findById(req.params.id);
        if (!session) return res.status(404).json({ error: "Session not found" });
        res.json(session);
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch session" });
    }
});

// Soft delete a session
app.patch("/sessions/:email/:id/soft-delete", async (req, res) => {
    try {
        const ChatSession = getSessionModel(req.params.email);
        const session = await ChatSession.findByIdAndUpdate(
            req.params.id,
            { isDeleted: true },
            { new: true }
        );
        if (!session) return res.status(404).json({ error: "Session not found" });
        res.json({ message: "Session deleted successfully" });
    } catch (error) {
        res.status(500).json({ error: "Failed to delete session" });
    }
});

// Rename a session
app.patch("/sessions/:email/:id/rename", async (req, res) => {
    try {
        const { title } = req.body;
        if (!title) return res.status(400).json({ error: "Title is required" });

        const ChatSession = getSessionModel(req.params.email);
        const session = await ChatSession.findByIdAndUpdate(
            req.params.id,
            { title: title },
            { new: true }
        );
        if (!session) return res.status(404).json({ error: "Session not found" });
        res.json(session);
    } catch (error) {
        res.status(500).json({ error: "Failed to rename session" });
    }
});

app.post("/stream", upload.single("image"), async (req, res) => {
    const userMessage = req.body.message;
    const userEmail = req.body.email;
    const selectedModel = req.body.model || "gemini-2.5-flash";
    const webSearch = req.body.webSearch;
    let sessionId = req.body.sessionId;

    if (!userMessage || !userEmail) {
        return res.status(400).send("Message and Email are required");
    }

    const geminiParts = buildParts(userMessage, req.file);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    try {
        const ChatSession = getSessionModel(userEmail);
        let sessionDoc;
        let isNewSession = false;

        if (sessionId) {
            sessionDoc = await ChatSession.findById(sessionId);
        }

        if (!sessionDoc) {
            isNewSession = true;
            // Create title from first few words of message
            const title = userMessage.split(" ").slice(0, 5).join(" ") + "...";
            sessionDoc = new ChatSession({
                email: userEmail,
                title: title,
                messages: []
            });
            await sessionDoc.save();
            sessionId = sessionDoc._id;
        }

        // Send the session ID to the client immediately
        res.write(`event: session_id\ndata: ${sessionId}\n\n`);

        // Prepare history for Gemini
        const dbHistory = sessionDoc.messages.map(h => ({
            role: h.role,
            parts: h.parts.map(p => ({ text: p.text }))
        }));

        const history = [...initialPrompt, ...dbHistory];

        if (webSearch === "true") {
            const scrapeTime = nowIST();
            const scraperUrl = process.env.SCRAPER_URL || "http://localhost:3001";
            const url = `${scraperUrl}/scrape?query=${encodeURIComponent(userMessage)}`;
            const scrapeResponse = await fetch(url);
            const data = await scrapeResponse.json();

            geminiParts.push({ text: `Web-Scraped-Data: ${JSON.stringify(data)}` });
         

            const scrapeMsg = {
                role: "user",
                parts: [
                    { text: `Web-Scraped-Data: ${JSON.stringify(data)}` },
                   
                ]
            };

            history.push(scrapeMsg);
            sessionDoc.messages.push(scrapeMsg);
                
            // Send sources to client
            const sources = data.results.map(r => ({ title: r.title, link: r.link }));
            res.write(`event: sources\ndata: ${JSON.stringify(sources)}\n\n`);
        }

        // Add current user message
        sessionDoc.messages.push({
            role: "user",
            parts: [
                { text: userMessage },
                
            ]
        });

        const model = genAI.getGenerativeModel({ model: selectedModel });
        const chatSession = model.startChat({ history: history });

        let responseText = "";
        const stream = await chatSession.sendMessageStream(geminiParts);

        for await (const chunk of stream.stream) {
            const text = typeof chunk.text === "function" ? chunk.text() : chunk.text || "";
            responseText += text;
            if (text) res.write(`data: ${JSON.stringify({ text })}\n\n`);
        }

        // Save model response
        sessionDoc.messages.push({
            role: "model",
            parts: [
                { text: responseText },
              
            ]
        });

        await sessionDoc.save();
        console.log(`Chat saved to session ${sessionId}`);

        res.write(`event: end\ndata: done\n\n`);
        res.end();

    } catch (error) {
        console.error(error);
        res.write(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`);
        res.end();
    }
});

// Share a session
app.post("/share", async (req, res) => {
    try {
        const { email, sessionId } = req.body;
        if (!email || !sessionId) return res.status(400).json({ error: "Email and Session ID are required" });

        const ChatSession = getSessionModel(email);
        const session = await ChatSession.findById(sessionId);
        if (!session) return res.status(404).json({ error: "Session not found" });

        const sharedSession = new SharedSession({
            originalSessionId: session._id,
            originalUserEmail: email,
            title: session.title,
            messages: session.messages
        });

        await sharedSession.save();
        res.json({ shareId: sharedSession._id });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to share session" });
    }
});

// Get a shared session
app.get("/shared/:id", async (req, res) => {
    try {
        const session = await SharedSession.findById(req.params.id);
        if (!session) return res.status(404).json({ error: "Shared session not found" });
        res.json(session);
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch shared session" });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log("Backend running on http://localhost:3000");
});  