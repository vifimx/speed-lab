# 部署独立测速站

项目由静态页面、按需运行的 Python 测速后端、可选的系统调参接口组成。浏览器保存最近的测试设置和历史。WebSocket 每条连接单独传输，HTTP/2 和 HTTP/3 可以在一个连接上复用多个请求。界面按协商到的协议记录结果。P10 为低速端的十分位数，峰值、端到端均速和后半程均速应分开看。

## 测速与登录

以下路径对应仓库自带的 systemd 单元。需要 Python 3.11+、aiohttp、iproute2，以及支持 Lua、auth_request 和所需 HTTP 版本的 Nginx。模板使用 `www` 作为服务用户和 Nginx 工作进程组，使用其他账户时同步修改单元和文件组。HTTP/3 需要支持 QUIC 的 Nginx、TLS 证书和 UDP 443。只部署 HTTP/1.1 和 HTTP/2 时，可移除 QUIC 监听和 http3 指令，并在协议映射中用空字符串代替 $http3。

在仓库根目录以 root 安装，按自己的域名配置 HTTPS：

```sh
install -d /www/wwwroot/desktop-speed/s /www/server/desktop-speed /etc/nginx/speed-lab
cp -R site/. /www/wwwroot/desktop-speed/s/
install -m 0644 backend/*.py /www/server/desktop-speed/
install -m 0644 deploy/bt-desktop-speed.* /etc/systemd/system/
install -m 0644 deploy/*.lua deploy/access-site.conf deploy/protocol-*.conf /etc/nginx/speed-lab/
systemctl daemon-reload
systemctl enable --now bt-desktop-speed.socket
```

登录表单使用站点自行创建的账户、SHA-512 crypt 密码散列和 32 字节随机签名密钥。首次部署运行以下命令并按提示输入新密码。请保留已经在用的凭据文件。

```sh
( set -euC; umask 027; openssl rand 32 > /etc/nginx/speed-lab/access.key )
( set -euC; umask 027; hash=$(openssl passwd -6); printf '%s:%s\n' speeduser "$hash" > /etc/nginx/speed-lab/web.htpasswd )
chgrp www /etc/nginx/speed-lab/access.key /etc/nginx/speed-lab/web.htpasswd
```

在 Nginx 的 http 块引入 `/etc/nginx/speed-lab/protocol-map.conf`。已有 WebSocket connection_upgrade 映射时保留一个定义。按 `deploy/site.conf.example` 设置域名与证书。执行 `nginx -t` 通过后重新加载 Nginx，用自己的账号验证解锁、单连接下载与延迟探针。系统指标默认从 eth0 获取。更换设备名时同步调整 backend/telemetry.py 和可选 admin/linux_controls.py。数据上限在 site/limits.json。测速进程在最后一个请求结束后空闲约 45 秒退出。

## 可选的 Skyline 设置面板

需要本机已安装兼容的 Skyline 守护进程、ssctl、ethtool 和 iproute2。发包策略面板还需要 Skyline fork 的 extensions/fullstream 扩展及其 root-only Unix socket。单纯测速可以只部署前一节。管理密钥与站点解锁密码独立。

```sh
install -d /usr/local/lib/speed-tuning
install -m 0644 admin/*.py /usr/local/lib/speed-tuning/
install -d -m 0700 /etc/speed-tuning
( set -euC; umask 077; openssl rand -hex 32 > /etc/speed-tuning/admin.key )
printf '%s\n' SPEED_PUBLIC_ORIGIN=https://speed.example.org > /etc/speed-tuning/site.env
install -m 0644 deploy/speed-tuning*.service deploy/speed-tuning.socket /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now speed-tuning.socket
systemctl enable speed-tuning-link.service
```

将示例 Origin 替换为完整的实际 HTTPS 来源。页面读取运行值和持久值，写入时需要管理密钥。完整冗余策略通过本地套接字核对版本并回读。冲突时保留草稿，可重新载入。测试全局设置前记录原值，尽量在测速空闲时操作。发布仓库只包含代码、部署模板和生成的网页样本图片。

**逐副本设置**需要支持 `sky_multi_v2` 的 TC 对象和控制器。在固定模式或兼容自动策略的间隔表中选择份数，再设置统一间隔或逐副本覆盖。每个副本的实际间隔等于固定毫秒数加上该连接平滑 RTT 的指定比例。固定间隔留空时继承基础值。举例来说，RTT 为 200 ms 时，两段分别填“3 ms + 2.5%”和“7 ms + 0%”，三份数据将计划在 0、8、15 ms 发出。预览中的 RTT 仅用于换算，服务器发送时读取连接上的测量值。

“窗口与排队”显示网卡当前和最大收发队列对数，以及每个 fq 叶队列的容量。驱动缩减活动队列后可能保留已配置的叶队列。比较策略时，可在同一客户端交替进行单连接与四连接下载，每轮传输相同大小并等上一轮结束，再比较有效均速和后半程均速。

服务器传输设置只需选择固定份数、自动调节或仅复制首段。固定模式直接填写普通包和重传包份数，相关倍率才显示副本间隔表。自动模式统一选择实时反馈或兼容策略。实时反馈支持普通包和重传包各自的份数与间隔上下限、整串 RTT 预算、并发普通和重传上限以及加档最低增益，实际可设置的范围取决于已加载的内核程序。网页显示线上和草稿的线路规则影响，可直接打开匹配预览。草稿在“保存并应用”后写入服务器并回读。测速方式、大小和并发等测试偏好保存在当前浏览器。

“地区、运营商与时段”需要 Skyline 的路由规则控制器。可直接填写默认、单地区、单运营商或组合规则，在每个范围内设置全天、跨午夜或嵌套时段。每项空白表示继承。每条规则可选「固定和自动」「仅用于固定」或「仅作自动起点」。只有实时自动规则时，固定模式使用全局配置。兼容自动策略使用全局配置和间隔表。地区与运营商各自的规则同时改到同一个字段时，运营商优先。预览使用本地库匹配输入的 IPv4/IPv6，列出继承顺序和每项来源。预览把已应用值与未保存草稿并列展示。所有设置共用管理密钥，服务端回读后显示运行状态。已配置的规则按新连接生效，自动模式继续在全局上下限内调节。

测速记录在开始与结束时读取全局发包策略及线路规则的版本。整机出口包含其他连接的流量。主动副本取 TC 成功提交的字节增量，TCP 重传累计测速连接相邻采样之间的内核计数差。仅发送一份时，TCP 仍可能重传。比较多个设置时，应同时查看相同有效下载量下的传输耗时、重传和主动副本。
