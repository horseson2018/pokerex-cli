-- One CLI connection owns the visible pane for the lifetime of its phone view.
-- EOF also releases it if the companion exits without an explicit close.
local session, block = rex.args.session, rex.args.block
local target = { session_id = session, block_ids = { block } }
local function call(method, args)
  local result, err = rex.call(method, args)
  assert(result, tostring(err))
  return result
end
local function terminal(method, args)
  return call("com.superlogical.terminal." .. method, {
    session_id = session, block_id = block, args = args or {},
  })
end
local first = io.read("*l")
if not first then return end
call("session.attach", { session_id = session })
local original = terminal("size")
local function resize(line)
  local columns, rows = line:match("(%d+) (%d+)$")
  terminal("resize", { columns = tonumber(columns), rows = tonumber(rows) })
end
-- Store our desired size before taking ownership. A subsequent resize only
-- changes our request, so rotating a phone cannot take control back from Mac.
resize(first)
local function take()
  return call("session.own_block", {
    session_id = session, block_ids = { block }, mode = "take",
  }).blocks[1].owner
end
local owner = take()
for line in io.lines() do
  resize(line)
  if line:match("^take ") then take() end
end
local current = terminal("size")
local nextOwner = call("session.disown_block", target).blocks[1].owner
if current.owner == owner and not nextOwner then
  terminal("resize", { columns = original.columns, rows = original.rows })
end
