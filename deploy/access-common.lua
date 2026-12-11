local access = {}
local bit = require("bit")
local ffi = require("ffi")
local cookie_name = "__Host-speedlab_access"
local cookie_pattern = cookie_name:gsub("(%W)", "%%%1")
local duration = 86400
local file = assert(io.open("/etc/nginx/speed-lab/access.key", "rb"))
local secret = file:read("*a")
file:close()
assert(#secret == 32)

function access.safe_path(value)
    if type(value) == "string" and #value <= 1500 and value:sub(1,1) == "/"
        and value:sub(1,2) ~= "//" and not value:find("[\\%c]")
        and not value:lower():find("%%5c") and not value:lower():find("%%2f", 2)
        and not value:match("^/__access/") then
        return value
    end
    return "/"
end

local function signature(expires)
    return ngx.encode_base64(ngx.hmac_sha1(secret, ngx.var.host .. ":" .. expires), true)
end

local function equals(a, b)
    if #a ~= #b then return false end
    local diff = 0
    for i = 1, #a do
        diff = bit.bor(diff, bit.bxor(a:byte(i), b:byte(i)))
    end
    return diff == 0
end

function access.verify(username, password)
    local credentials = assert(io.open("/etc/nginx/speed-lab/web.htpasswd","r"))
    local account, hash = credentials:read("*l"):match("^([^:]+):(.+)$")
    credentials:close()
    if username ~= account or not hash or not hash:match("^%$6%$") or password:find("%z") then
        return false
    end
    if not package.loaded.speedlab_crypt then
        pcall(ffi.cdef, "char *crypt(const char *, const char *);")
        package.loaded.speedlab_crypt = ffi.load("libcrypt.so.1")
    end
    -- crypt() uses process-local storage. This call and copy do not yield.
    local value = package.loaded.speedlab_crypt.crypt(password, hash)
    return value ~= nil and equals(ffi.string(value), hash)
end

function access.allowed()
    local cookie = ngx.var.http_cookie or ""
    for entry in cookie:gmatch("[^;]+") do
        local token = entry:match("^%s*" .. cookie_pattern .. "=(%S+)%s*$")
        if token then
            local expires, mac = token:match("^(%d+)%.([A-Za-z0-9+/]+)$")
            if expires then
                local now, deadline = ngx.time(), tonumber(expires)
                if deadline >= now and deadline <= now + duration and equals(mac, signature(expires)) then
                    return true
                end
            end
        end
    end
    return false
end

function access.unlock()
    local expires = tostring(ngx.time() + duration)
    ngx.header["Set-Cookie"] = cookie_name .. "=" .. expires .. "." .. signature(expires)
        .. "; Path=/; Max-Age=" .. duration .. "; Secure; HttpOnly; SameSite=Lax"
end

function access.escape(value)
    return (value:gsub("&", "&amp;"):gsub("<", "&lt;"):gsub(">", "&gt;"):gsub('"', "&quot;"))
end

return access
