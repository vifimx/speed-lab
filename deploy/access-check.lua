local access = package.loaded.speedlab_access or dofile("/etc/nginx/speed-lab/access-common.lua")
package.loaded.speedlab_access = access
return ngx.exit(access.allowed() and 204 or 403)
