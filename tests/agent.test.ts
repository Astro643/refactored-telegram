import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import {
  offToolsUsed,
  parseAgentPlanInput,
  parseAgentTurn,
  parsePlanFiles,
  parseToolsOff,
  safeUploadName,
  uploadPath,
  type AgentTodos,
} from "../app/lib/agent.ts"

const TOOL_CALL = { tool: "discord_list_channels", label: "List channels", arguments: {} }

describe("parseAgentTurn memory fields", () => {
  it("reads todos and scratchpad off a tool turn", () => {
    const turn = parseAgentTurn({
      type: "tool",
      call: TOOL_CALL,
      todos: { done: ["read channels"], remaining: ["create #news"], blocked: [] },
      scratchpad: "general = 111",
    })
    assert.equal(turn?.type, "tool")
    assert.deepEqual(turn?.todos, { done: ["read channels"], remaining: ["create #news"], blocked: [] })
    assert.equal(turn?.scratchpad, "general = 111")
  })

  it("reads memory off a final turn too", () => {
    const turn = parseAgentTurn({
      type: "final",
      answer: "done",
      todos: { done: ["everything"], remaining: [], blocked: [] },
      scratchpad: "",
    })
    assert.equal(turn?.type, "final")
    assert.deepEqual(turn?.todos?.done, ["everything"])
    assert.equal(turn?.scratchpad, "")
  })

  it("leaves memory undefined when the model does not send it", () => {
    const turn = parseAgentTurn({ type: "tool", call: TOOL_CALL })
    assert.equal(turn?.type, "tool")
    assert.equal(turn?.todos, undefined)
    assert.equal(turn?.scratchpad, undefined)
  })

  it("drops malformed todos but keeps a valid scratchpad", () => {
    const turn = parseAgentTurn({
      type: "tool",
      call: TOOL_CALL,
      todos: "not a list",
      scratchpad: 42,
    })
    assert.equal(turn?.todos, undefined)
    assert.equal(turn?.scratchpad, undefined)
  })

  it("sanitizes todo lists: strings only, capped length and count", () => {
    const many = Array.from({ length: 30 }, (_, i) => `item ${i}`)
    const turn = parseAgentTurn({
      type: "tool",
      call: TOOL_CALL,
      todos: { done: ["ok", 7, "  ", null], remaining: many, blocked: ["x".repeat(500)] },
    })
    const todos = turn?.todos as AgentTodos
    assert.deepEqual(todos.done, ["ok"])
    assert.equal(todos.remaining.length, 20)
    assert.equal(todos.blocked[0].length, 200)
  })

  it("caps the scratchpad length", () => {
    const turn = parseAgentTurn({
      type: "final",
      answer: "done",
      scratchpad: "y".repeat(5000),
    })
    assert.equal(turn?.scratchpad?.length, 2000)
  })

  it("parses a parallel tools batch with memory fields", () => {
    const turn = parseAgentTurn({
      type: "tools",
      calls: [TOOL_CALL, { tool: "discord_list_roles", label: "Roles", arguments: {} }],
      todos: { done: [], remaining: ["inspect"], blocked: [] },
      scratchpad: "ids noted",
    })
    assert.equal(turn?.type, "tools")
    if (turn?.type === "tools") assert.equal(turn.calls.length, 2)
    assert.deepEqual(turn?.todos?.remaining, ["inspect"])
    assert.equal(turn?.scratchpad, "ids noted")
  })

  it("rejects batches that are empty, oversized, or contain an invalid call", () => {
    assert.equal(parseAgentTurn({ type: "tools", calls: [] }), null)
    assert.equal(
      parseAgentTurn({ type: "tools", calls: Array.from({ length: 5 }, () => TOOL_CALL) }),
      null,
    )
    assert.equal(parseAgentTurn({ type: "tools", calls: [TOOL_CALL, { tool: "not_a_tool" }] }), null)
    assert.equal(parseAgentTurn({ type: "tools" }), null)
  })

  it("still rejects turns without a valid call or answer", () => {
    assert.equal(parseAgentTurn({ type: "tool", todos: { done: ["x"], remaining: [], blocked: [] } }), null)
    assert.equal(parseAgentTurn({ type: "final", todos: { done: ["x"], remaining: [], blocked: [] } }), null)
    assert.equal(parseAgentTurn(null), null)
  })
})

describe("parseAgentPlanInput memory fields", () => {
  const PLAN = {
    type: "plan",
    prompt: "post a welcome",
    summary: "Post a welcome",
    steps: [{ tool: "discord_send_message", label: "Say hi", arguments: { channel_id: "general", content: "hi" } }],
  }

  it("accepts a self-contained plan with answer, todos and scratchpad", () => {
    const plan = parseAgentPlanInput({
      ...PLAN,
      answer: "posted the welcome in #general",
      todos: { done: [], remaining: ["post welcome"], blocked: [] },
      scratchpad: "general = #general",
    })
    assert.equal(plan?.answer, "posted the welcome in #general")
    assert.deepEqual(plan?.todos, { done: [], remaining: ["post welcome"], blocked: [] })
    assert.equal(plan?.scratchpad, "general = #general")
  })

  it("leaves the memory fields undefined when absent or malformed", () => {
    const plan = parseAgentPlanInput({ ...PLAN, todos: "junk", scratchpad: 7, answer: "   " })
    assert.equal(plan?.todos, undefined)
    assert.equal(plan?.scratchpad, undefined)
    assert.equal(plan?.answer, undefined)
  })

  it("still requires a prompt and valid steps", () => {
    assert.equal(parseAgentPlanInput({ ...PLAN, prompt: "" }), null)
    assert.equal(parseAgentPlanInput({ ...PLAN, steps: [] }), null)
    assert.equal(parseAgentPlanInput({ ...PLAN, steps: [{ tool: "bogus", label: "x", arguments: {} }] }), null)
  })
})

describe("Console tool toggles", () => {
  it("keeps only known tool ids and drops duplicates", () => {
    assert.deepEqual(parseToolsOff(["browser", "nope", "browser", 3, "web_search"]), ["browser", "web_search"])
    assert.deepEqual(parseToolsOff("browser"), [])
    assert.deepEqual(parseToolsOff(undefined), [])
  })

  it("reports which switched-off tools a plan still uses", () => {
    const steps = [{ tool: "sandbox_web_search" }, { tool: "sandbox_browse" }]
    assert.deepEqual(offToolsUsed(steps, ["web_search", "research"]), ["Web search"])
    assert.deepEqual(offToolsUsed(steps, []), [])
    assert.deepEqual(offToolsUsed(steps, undefined), [])
  })
})

describe("Code and Subagents toggles", () => {
  it("accepts the two new ids", () => {
    assert.deepEqual(parseToolsOff(["code", "subagents", "bogus"]), ["code", "subagents"])
  })

  it("flags a plan that still runs code after Code was switched off", () => {
    const steps = [{ tool: "sandbox_exec" }]
    assert.deepEqual(offToolsUsed(steps, ["code"]), ["Code"])
    assert.deepEqual(offToolsUsed(steps, ["subagents"]), [])
  })

  it("keeps the switched-off list and attached files on a plan that is sent back", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000"
    const plan = parseAgentPlanInput({
      type: "plan",
      prompt: "summarise my file",
      summary: "Read the file",
      steps: [{ tool: "sandbox_exec", label: "Read", arguments: { command: "cat /uploads/a.csv" } }],
      off: ["subagents", "nope"],
      files: [{ id, name: "a.csv" }],
    })
    assert.deepEqual(plan?.off, ["subagents"])
    assert.deepEqual(plan?.files, [{ id, name: "a.csv" }])
  })
})

describe("attached file names", () => {
  it("reduces a name to a plain file name", () => {
    assert.equal(safeUploadName("../../etc/passwd"), "passwd")
    assert.equal(safeUploadName("C:\\Users\\me\\notes final.txt"), "notes final.txt")
    assert.equal(safeUploadName(".hidden"), "hidden")
    assert.equal(safeUploadName("a;rm -rf *.csv"), "a_rm -rf _.csv")
    assert.equal(safeUploadName("///"), "file.txt")
    assert.equal(uploadPath("x.csv"), "/uploads/x.csv")
  })

  it("drops entries without a real id and caps the count", () => {
    const id = (n: number) => `123e4567-e89b-12d3-a456-42661417400${n}`
    const files = parsePlanFiles([
      { id: "not-an-id", name: "a.txt" },
      { id: id(1), name: 5 },
      ...[0, 1, 2, 3, 4, 5, 6].map((n) => ({ id: id(n), name: `f${n}.txt` })),
    ])
    assert.equal(files?.length, 5)
    assert.equal(parsePlanFiles("x"), undefined)
    assert.equal(parsePlanFiles([]), undefined)
  })
})
