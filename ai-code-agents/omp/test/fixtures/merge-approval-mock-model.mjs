// A scripted OpenAI-compatible endpoint on 127.0.0.1 for the merge-approval host test: no real provider, no
// credentials. The main model answers every message of the person with one `task` call; the subagent runs the
// merge command in MERGE_COMMAND once. Each request's tool names and message text go to MOCK_LOG.
// MERGE_TASKS subagents start at once (default 1); with more than one, each waits before it runs the command.
import { appendFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"

const log = process.env.MOCK_LOG
writeFileSync(log, "")
const sse = (res, chunks) => { res.writeHead(200, { "content-type": "text/event-stream" }); for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`); res.write("data: [DONE]\n\n"); res.end() }
const chunk = (delta, finish = null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason: finish }] })
const say = (t) => [chunk({ role: "assistant", content: t }), chunk({}, "stop")]
const call = (name, args) => [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls")]
const flat = (c) => (typeof c === "string" ? c : JSON.stringify(c))
let task = 0
const count = Number(process.env.MERGE_TASKS ?? 1)

createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    if (!req.url.includes("chat/completions")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "mock", object: "model" }] })) }
    const { messages, tools: defs = [] } = JSON.parse(body)
    const tools = defs.map((t) => t.function?.name)
    const last = messages.at(-1)
    appendFileSync(log, `${JSON.stringify({ main: tools.includes("task"), role: last.role, text: flat(last.content) })}\n`)
    if (tools.includes("task")) {
      // Hooks add their own user messages after the person's, so look at the whole run of them.
      const turn = messages.slice(messages.findLastIndex((m) => m.role !== "user") + 1)
      if (!/please run it|merge o\/r/.test(flat(turn.map((m) => m.content)))) return sse(res, say("main done"))
      return sse(res, call("task", { context: "Run one command.", tasks: Array.from({ length: count }, () => ({ name: `Merger${++task}`, agent: "merger", solutionSpace: "one command", task: "Run the command.\n\nModel reason: only this agent has the bash tool in this test.\n\nDone when:\n- it ran" })) }))
    }
    if (tools.includes("bash") && !messages.some((m) => m.role === "tool") && flat(messages.map((m) => m.content)).includes("Run the command")) return setTimeout(() => sse(res, call("bash", { command: process.env.MERGE_COMMAND })), count > 1 ? 4000 : 0)
    sse(res, say("noop"))
  })
}).listen(Number(process.env.MOCK_PORT), "127.0.0.1", () => console.log("ready"))
