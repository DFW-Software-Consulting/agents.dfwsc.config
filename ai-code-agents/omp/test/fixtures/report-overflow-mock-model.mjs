// A scripted OpenAI-compatible endpoint on 127.0.0.1 for report-overflow-host.test.mjs: no provider, no credentials.
// The main model starts one `worker` task on "go:<mode>"; the worker hands back a long valid report, as a plain final
// message or through `yield`. Each request's tool names and message text go to MOCK_LOG.
import { appendFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"

const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike"]
// Non-repeating lines: a repeating text trips omp's loop detector.
const lines = (from) => Array.from({ length: 60 }, (_, i) => `${words[(from + i) % 13]}-${((from + i) * 7919) % 1000} \u{1F600} ${words[(i * 5) % 13]}`)
const REPORT = ["Outcome: done.", ...lines(0), "MIDMARK-7c1e", ...lines(60), "Acceptance check", "- tests pass : met : ran suite, 14 passed", "- push : not met : blocked by merge gate", "Context docs: none in this repo"].join("\n")
const log = process.env.MOCK_LOG
writeFileSync(log, "")
const sse = (res, chunks) => { res.writeHead(200, { "content-type": "text/event-stream" }); for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`); res.write("data: [DONE]\n\n"); res.end() }
const chunk = (delta, finish = null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason: finish }] })
const say = (t) => [chunk({ role: "assistant", content: t }), chunk({}, "stop")]
const call = (name, args) => [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls")]
const flat = (c) => (typeof c === "string" ? c : JSON.stringify(c))

createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    if (!req.url.includes("chat/completions")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "mock", object: "model" }] })) }
    const { messages, tools: defs = [] } = JSON.parse(body)
    const tools = defs.map((t) => t.function?.name)
    const last = messages.at(-1)
    const all = messages.map((m) => flat(m.content ?? "")).join("\n")
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join(""))).join("\n")
    appendFileSync(log, `${JSON.stringify({ tools, text })}\n`)
    if (tools.includes("task")) {
      const mode = /go:(\w+)/.exec(all)?.[1] // the bridge adds its own context message after the prompt
      if (mode && !messages.some((m) => m.role === "tool")) {
        const item = { name: "Worker", agent: "worker", solutionSpace: "one report", task: `Report. MODE:${mode}\n\nModel reason: the scripted mock model plays this worker.\n\nDone when:\n- reported` }
        if (mode === "yield") item.outputSchema = { type: "object", properties: { report: { type: "string" } }, required: ["report"] }
        return sse(res, call("task", { context: "Report back.", tasks: [item] }))
      }
      return sse(res, say("main done"))
    }
    // Title and task-label requests carry the task text too, but no tools.
    if (/MODE:yield/.test(all) && tools.includes("yield") && !messages.some((m) => m.role === "tool")) return sse(res, call("yield", { data: { report: REPORT } }))
    if (/MODE:plain/.test(all) && tools.length && !messages.some((m) => m.role === "assistant")) return sse(res, say(REPORT))
    sse(res, say("noop"))
  })
}).listen(Number(process.env.MOCK_PORT), "127.0.0.1", () => console.log("ready"))
