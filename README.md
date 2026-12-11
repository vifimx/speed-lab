# Speed Lab

自托管的浏览器网络测速站，可对照 HTTP/1.1、HTTP/2、HTTP/3 和 WebSocket，并同时记录吞吐、延迟探针、抖动及 Linux TCP 指标。支持单连接、多连接、定时和定量测试，以及网页资源加载样本。测速后端由 systemd 套接字按需启动。

- `site/` 是静态页面和图表，包含可折叠的全程冗余与 fq 设置。
- `backend/` 负责传输和单次测试的遥测。
- `admin/` 是可选管理接口，带独立管理密钥和同源校验。
- `deploy/` 提供 Nginx、登录保护与 systemd 模板。

[部署与验证指南](DEPLOY.md) · [Skyline 发包扩展与参数说明](https://github.com/vifimx/skyline-speeder/tree/main/extensions/fullstream)
