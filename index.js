local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local ServerScriptService = game:GetService("ServerScriptService")

local CONFIG = {
	SERVER_URL = "https://replitalive.onrender.com",
	API_KEY = "PUT_YOUR_NEW_API_KEY_HERE", -- must match API_PASSCODE on the bridge
	REQUEST_INTERVAL = 5,
	MAX_RETRIES = 3,
	DEBUG_MODE = false,
}

-- game.JobId is an empty string in Studio
local JOB_ID = game.JobId ~= "" and game.JobId or "Studio"

local processedCommands = {}
local commandsProcessed = 0

----------------------------------------------------------------------
-- Logging
----------------------------------------------------------------------

local function Log(level, message)
	if level == "DEBUG" and not CONFIG.DEBUG_MODE then
		return
	end

	local line = string.format("[Bridge][%s] %s", level, message)
	if level == "ERROR" then
		warn(line)
	else
		print(line)
	end
end

----------------------------------------------------------------------
-- HTTP
----------------------------------------------------------------------

local function MakeRequest(method, endpoint, body)
	local request = {
		Url = CONFIG.SERVER_URL .. endpoint,
		Method = method,
		Headers = {
			["x-api-key"] = CONFIG.API_KEY,
			["x-server-jobid"] = JOB_ID,
		},
	}

	if body then
		local ok, encoded = pcall(HttpService.JSONEncode, HttpService, body)
		if not ok then
			return nil, "JSON encoding failed: " .. tostring(encoded)
		end
		request.Body = encoded
		request.Headers["Content-Type"] = "application/json"
	end

	local lastError
	for attempt = 0, CONFIG.MAX_RETRIES do
		local ok, response = pcall(HttpService.RequestAsync, HttpService, request)

		if ok and response.Success then
			local decodedOk, decoded = pcall(HttpService.JSONDecode, HttpService, response.Body)
			if decodedOk then
				return decoded
			end
			return nil, "Invalid JSON response"
		end

		if ok then
			lastError = string.format("HTTP %d %s", response.StatusCode, response.StatusMessage)
			-- Client errors (wrong key, bad request) will not fix themselves
			if response.StatusCode >= 400 and response.StatusCode < 500 and response.StatusCode ~= 429 then
				break
			end
		else
			lastError = tostring(response)
		end

		if attempt < CONFIG.MAX_RETRIES then
			task.wait(2 ^ attempt)
		end
	end

	return nil, lastError
end

----------------------------------------------------------------------
-- Compiling
----------------------------------------------------------------------

-- Uses the built-in loadstring if enabled, otherwise the Loadstring module
local function GetCompiler()
	local ok, fn = pcall(loadstring, "return true")
	if ok and fn then
		return loadstring
	end

	local folder = ServerScriptService:FindFirstChild("ExternalCommands")
	local module = folder and folder:FindFirstChild("Loadstring")
	if module then
		local ok, compiler = pcall(require, module)
		if ok and type(compiler) == "function" then
			return compiler
		end
	end

	return nil
end

local compiler = GetCompiler()

----------------------------------------------------------------------
-- Command execution
----------------------------------------------------------------------

-- Makes sure a result can be sent as JSON
local function MakeSendable(value)
	if value == nil then
		return nil
	end

	local kind = typeof(value)
	if kind == "string" or kind == "number" or kind == "boolean" then
		return value
	end

	if kind == "table" then
		local ok = pcall(HttpService.JSONEncode, HttpService, value)
		if ok then
			return value
		end
	end

	return tostring(value)
end

local function ExecuteCommand(source)
	local compileOk, fn, compileError = pcall(compiler, source)
	if not compileOk then
		return false, "Load error: " .. tostring(fn)
	end
	if not fn then
		return false, "Compile error: " .. tostring(compileError)
	end

	local ok, result = pcall(fn)
	if not ok then
		return false, "Execution error: " .. tostring(result)
	end

	return true, result
end

local function HandleCommand(commandData)
	local requestId = commandData.playerId or "unknown"
	local ok, result = ExecuteCommand(commandData.command)

	local response = {
		playerId = requestId,
		commandId = commandData.commandId,
		success = ok,
		metadata = { serverId = JOB_ID, timestamp = os.time() },
	}

	if ok then
		local value = MakeSendable(result)
		if value ~= nil then
			response.data = { result = value }
		end
	else
		response.error = result
		Log("ERROR", result)
	end

	commandsProcessed += 1

	local _, sendError = MakeRequest("POST", "/data-response", response)
	if sendError then
		Log("ERROR", "Failed to send response for " .. requestId .. ": " .. sendError)
	end
end

----------------------------------------------------------------------
-- Health and cleanup
----------------------------------------------------------------------

local function SendHealthCheck()
	local _, err = MakeRequest("POST", "/health", {
		status = "online",
		serverId = JOB_ID,
		playerCount = #Players:GetPlayers(),
		maxPlayers = Players.MaxPlayers,
		uptime = time(),
		placeId = game.PlaceId,
		commandsProcessed = commandsProcessed,
	})
	if err then
		Log("ERROR", "Health check failed: " .. err)
	end
end

local function CleanupProcessedCommands()
	local now = os.time()
	for commandId, timestamp in pairs(processedCommands) do
		if now - timestamp > 300 then
			processedCommands[commandId] = nil
		end
	end
end

----------------------------------------------------------------------
-- Main loop
----------------------------------------------------------------------

local function Poll()
	local endpoint = "/get-command?serverJobId=" .. HttpService:UrlEncode(JOB_ID)
	local commandData, err = MakeRequest("GET", endpoint)
	if not commandData then
		Log("ERROR", "Failed to fetch command: " .. tostring(err))
		return
	end

	-- Only real commands carry a commandId
	local commandId = commandData.commandId
	if not commandId or processedCommands[commandId] then
		return
	end

	local target = commandData.targetJobId
	if target ~= "*" and target ~= JOB_ID then
		return
	end

	processedCommands[commandId] = os.time()
	Log("INFO", "Executing " .. commandId)

	-- Separate thread so a slow command doesn't stop polling
	task.spawn(HandleCommand, commandData)
end

----------------------------------------------------------------------
-- Startup
----------------------------------------------------------------------

if not CONFIG.SERVER_URL:match("^https?://") then
	error("[Bridge] SERVER_URL must start with http:// or https://")
end
if CONFIG.API_KEY == "" or CONFIG.API_KEY == "PUT_YOUR_NEW_API_KEY_HERE" then
	error("[Bridge] API_KEY is not configured")
end
if not compiler then
	error("[Bridge] Enable ServerScriptService.LoadStringEnabled or add a working Loadstring module")
end

Log("INFO", "Bridge starting on server " .. JOB_ID)

task.spawn(function()
	local lastHealthCheck = time()

	while true do
		-- pcall per iteration so one error doesn't kill the loop
		local ok, err = pcall(Poll)
		if not ok then
			Log("ERROR", "Poll failed: " .. tostring(err))
		end

		if time() - lastHealthCheck > 60 then
			lastHealthCheck = time()
			task.spawn(SendHealthCheck)
			CleanupProcessedCommands()
		end

		task.wait(CONFIG.REQUEST_INTERVAL)
	end
end)
