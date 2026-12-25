import express from "express"
import cors from "cors"
import http from "http"
import { Server } from "socket.io"
import { Redis } from "ioredis"
import "dotenv/config"

const app = express()
app.use(cors())

// Rooms are named after the Redis channel the client's server actions publish to.
const ROOM_PREFIX = "room:"

// maxRetriesPerRequest: null keeps subscriptions queued while Redis is down.
const subRedis = new Redis(process.env.REDIS_CONNECTION_STRING || "redis://localhost:6379", {
    maxRetriesPerRequest: null,
})

const server = http.createServer(app)
const clientOrigins = (process.env.CLIENT_ORIGIN || "http://localhost:3000")
    .split(",")
    .map((o) => o.trim())

const io = new Server(server, {
    cors: {
        origin: clientOrigins,
        methods: ["GET", "POST"],
        credentials: true,
    },
})

subRedis.on("message", (channel, message) => {
    io.to(channel).emit("room-update", message)
})

subRedis.on("error", (err) => {
    console.error("Redis subscription error", err)
})

// A Redis subscription belongs to one server's connection, so each server decides
// for itself from its own rooms. Never share this state between servers in Redis:
// a second server would skip subscribing, and a crash would leave stale entries.
const { adapter } = io.of("/")

adapter.on("delete-room", (room: string) => {
    if (!room.startsWith(ROOM_PREFIX)) return
    subRedis.unsubscribe(room).catch((err) => {
        console.error("Failed to unsubscribe:", room, err)
    })
})

io.on("connection", (socket) => {
    socket.on("join-room", (room: unknown) => {
        if (typeof room !== "string" || !room.startsWith(ROOM_PREFIX)) return
        socket.join(room)
        // Repeating a subscribe is harmless, and lets the next join retry a failed one.
        subRedis.subscribe(room).catch((err) => {
            console.error("Failed to subscribe:", room, err)
        })
    })
})

const PORT = process.env.PORT || 8080

server.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`)
})