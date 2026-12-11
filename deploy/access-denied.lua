local access = package.loaded.speedlab_access or dofile("/etc/nginx/speed-lab/access-common.lua")
package.loaded.speedlab_access = access
local uri = ngx.var.request_uri
local path = uri:match("^[^?]+") or "/"
ngx.header["Cache-Control"] = "no-store"
if (ngx.req.get_method() == "GET" or ngx.req.get_method() == "HEAD")
    and not ngx.var.http_upgrade
    and (ngx.var.http_sec_fetch_mode == "navigate" or not ngx.var.http_sec_fetch_mode)
    and not path:match("^/measure/") and not path:match("^/h3/") then
    return ngx.redirect("/__access/login?next=" .. ngx.escape_uri(access.safe_path(uri)), 302)
end
ngx.status = 403
ngx.header.content_type = "application/json; charset=utf-8"
ngx.say('{"error":"访问会话已过期，请刷新页面后登录"}')
