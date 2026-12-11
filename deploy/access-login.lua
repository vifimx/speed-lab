local access = package.loaded.speedlab_access or dofile("/etc/nginx/speed-lab/access-common.lua")
package.loaded.speedlab_access = access
local method = ngx.req.get_method()
local host = ngx.var.host
local next_path = access.safe_path(ngx.req.get_uri_args(4).next)
local error_text
ngx.header["Cache-Control"] = "no-store"
ngx.header["Referrer-Policy"] = "same-origin"
ngx.header["X-Content-Type-Options"] = "nosniff"
ngx.header["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

if method == "POST" then
    if ngx.var.http_origin ~= "https://" .. host then return ngx.exit(403) end
    ngx.req.read_body()
    local args, err = ngx.req.get_post_args(5)
    if err or not args or type(args.username) ~= "string" or type(args.password) ~= "string"
        or args.username:find("[:%c]") or #args.username > 80 or #args.password > 192 then
        return ngx.exit(400)
    end
    next_path = access.safe_path(args.next)
    if access.verify(args.username, args.password) then
        access.unlock()
        return ngx.redirect(next_path, 303)
    end
    ngx.status = 401
    error_text = "用户名或密码有误。"
elseif method == "GET" or method == "HEAD" then
    if access.allowed() then return ngx.redirect(next_path, 302) end
else
    ngx.header.Allow = "GET, HEAD, POST"
    return ngx.exit(405)
end

ngx.header.content_type = "text/html; charset=utf-8"
ngx.say([[<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · ]] .. access.escape(host) .. [[</title>
<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;min-height:100dvh;box-sizing:border-box;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{width:min(100%,360px);box-sizing:border-box;border:1px solid GrayText;border-radius:12px;padding:24px}
p{margin:0;color:GrayText}h1{font-size:23px;margin:6px 0 18px}label{display:block;margin:12px 0 5px}
input,button{box-sizing:border-box;width:100%;font:inherit;padding:9px 11px;border-radius:6px;border:1px solid GrayText}
button{margin-top:17px;background:#215eaa;color:white;cursor:pointer}.error{padding-bottom:6px;color:#d04c5d}
</style><main><p>]] .. access.escape(host) .. [[</p><h1>登录</h1>]]
.. (error_text and '<p class="error" role="alert">' .. error_text .. '</p>' or '')
.. [[<form id="site-login" method="post" action="/__access/login">
<input type="hidden" name="next" value="]] .. access.escape(next_path) .. [[">
<label for="username">用户名</label><input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required>
<label for="password">密码</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">登录</button></form></main></html>]])
