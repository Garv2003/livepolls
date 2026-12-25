import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { connect, createServer, type AddressInfo } from "node:net"
import path from "node:path"
import { Redis } from "ioredis"
import { io, type Socket } from "socket.io-client"

// Black-box tests: real server processes sharing one real Redis.
const REDIS_URL = process.env.REDIS_CONNECTION_STRING || "redis://localhost:6379"
const SERVER_DIR = path.resolve(__dirname, "..")

let redis: Redis | undefined
let servers: ChildProcess[] = []
let sockets: Socket[] = []

const getRedis = () => (redis ??= new Redis(REDIS_URL))
const newRoom = () => `room:test-${randomUUID()}`

async function freePort() {
    const probe = createServer().listen(0)
    await once(probe, "listening")
    const { port } = probe.address() as AddressInfo
    probe.close()
    await once(probe, "close")
    return port
}

function canConnect(port: number) {
    return new Promise<boolean>((resolve) => {
        const probe = connect(port, "localhost")
        probe.once("connect", () => {
            probe.destroy()
            resolve(true)
        })
        probe.once("error", () => resolve(false))
    })
}

async function startServer() {
    const port = await freePort()
    const child = spawn(process.execPath, ["--import", "tsx", "index.ts"], {
        cwd: SERVER_DIR,
        env: { ...process.env, PORT: String(port), REDIS_CONNECTION_STRING: REDIS_URL },
        stdio: ["ignore", "ignore", "inherit"],
    })
    servers.push(child)
    // Starting can be slow on a busy machine, so it gets its own, longer limit.
    await waitFor("server to start", () => canConnect(port), 45_000)
    return { child, port }
}

async function stopServer(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill("SIGKILL")
    await once(child, "exit")
}

async function waitFor(
    what: string,
    check: () => boolean | Promise<boolean>,
    timeoutMs = 10_000
) {
    const deadline = Date.now() + timeoutMs
    while (!(await check())) {
        if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
        await new Promise((resolve) => setTimeout(resolve, 25))
    }
}

async function joinRoom(port: number, room: string) {
    const socket = io(`http://localhost:${port}`, {
        forceNew: true,
        reconnectionDelay: 50,
        reconnectionDelayMax: 100,
    })
    sockets.push(socket)
    const received: string[] = []
    socket.on("room-update", (message: string) => received.push(message))
    await waitFor("client to connect", () => socket.connected)
    socket.emit("join-room", room)
    return { socket, received }
}

const subscribers = async (room: string) =>
    Number((await getRedis().pubsub("NUMSUB", room))[1])

const waitForSubscribers = (room: string, count: number) =>
    waitFor(`${count} server(s) subscribed`, async () => (await subscribers(room)) === count)

afterEach(async () => {
    sockets.forEach((socket) => socket.disconnect())
    await Promise.all(servers.map(stopServer))
    redis?.disconnect()
    sockets = []
    servers = []
    redis = undefined
})

test("clients on two servers both get updates for the same room", async () => {
    const [a, b] = await Promise.all([startServer(), startServer()])
    const room = newRoom()

    const first = await joinRoom(a.port, room)
    await waitForSubscribers(room, 1)
    const second = await joinRoom(b.port, room)
    await waitForSubscribers(room, 2)

    await getRedis().publish(room, "hello")
    await waitFor("both updates", () => first.received.length + second.received.length >= 2)
    assert.deepEqual(first.received, ["hello"])
    assert.deepEqual(second.received, ["hello"])
})

test("a room works again after the server that held it crashed", async () => {
    const crashed = await startServer()
    const room = newRoom()
    await joinRoom(crashed.port, room)
    await waitForSubscribers(room, 1)
    await stopServer(crashed.child)
    await waitForSubscribers(room, 0)

    const restarted = await startServer()
    const client = await joinRoom(restarted.port, room)
    await waitForSubscribers(room, 1)

    await getRedis().publish(room, "back")
    await waitFor("the update", () => client.received.length > 0)
    assert.deepEqual(client.received, ["back"])
})

test("a server unsubscribes only when its last client leaves the room", async () => {
    const server = await startServer()
    const room = newRoom()
    const leaving = await joinRoom(server.port, room)
    const staying = await joinRoom(server.port, room)
    await waitForSubscribers(room, 1)

    // Both have joined once both receive an update.
    await waitFor("both clients in the room", async () => {
        await getRedis().publish(room, "ping")
        return leaving.received.length > 0 && staying.received.length > 0
    })

    leaving.socket.disconnect()
    // Give a wrong unsubscribe time to happen; there is no event to wait for if it does not.
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(await subscribers(room), 1)
    await getRedis().publish(room, "still here")
    await waitFor("the update", () => staying.received.includes("still here"))

    staying.socket.disconnect()
    await waitForSubscribers(room, 0)
})
