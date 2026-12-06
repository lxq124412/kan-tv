# Oracle Cloud 免费服务器部署指南

## 概述

用 Oracle Cloud 免费 ARM 服务器做视频分片中转，解决源站按 IP 限速导致的卡顿问题。

**原理**：浏览器 → Oracle 服务器（不限速 IP）→ 源站

## 一、注册 Oracle Cloud

1. 访问 https://www.oracle.com/cn/cloud/free/
2. 点击「开始免费试用」，注册账号
3. **需要信用卡**（验证用，不扣费）
4. 选择「韩国/日本/新加坡」区域（离国内近，延迟低）

> ⚠️ 注册时区域选定后不能改，优先选韩国（首尔）或日本（东京）

## 二、创建免费实例

1. 登录控制台 → 「计算」→「实例」→「创建实例」
2. **名称**：随意（如 `kan-tv-proxy`）
3. **操作系统**：Ubuntu 22.04 或 Oracle Linux 8
4. **配置**：选 **Ampere A1**，2 OCPU + 12GB 内存（Always Free）
5. **SSH 密钥**：上传你的公钥，或生成新密钥下载私钥
6. 点击「创建」

> 💡 如果提示「Out of capacity」（没资源），多试几次或换区域。韩国首尔通常有货。

## 三、配置安全组（开放 8000 端口）

1. 实例详情页 → 「子网」链接
2. 点击「安全列表」→ 默认安全列表
3. 「添加入站规则」：
   - 协议：TCP
   - 端口：8000
   - 源：0.0.0.0/0（允许所有 IP）

## 四、连接服务器

```bash
# Windows 用 PowerShell 或 Git Bash
ssh -i /path/to/private-key.key ubuntu@你的服务器公网IP
```

## 五、部署代理服务

```bash
# 拉取代码
git clone https://github.com/lxq124412/kan-tv.git
cd kan-tv

# 运行部署脚本
bash deploy-oracle.sh
```

脚本会自动：
- 安装 Node.js 20
- 安装 pm2 进程守护
- 启动 `proxy-server.js`（精简版分片代理）
- 开放防火墙端口

## 六、验证服务

```bash
# 检查服务状态
pm2 list

# 测试健康接口
curl http://localhost:8000/api/health

# 测试分片代理（替换成真实的 m3u8 地址）
curl "http://localhost:8000/api/seg?url=https://example.com/index.m3u8"
```

## 七、前端配置代理地址

1. 打开你的网站 `https://kan-tv.onrender.com`
2. 按 F12 打开控制台
3. 执行：
```js
localStorage.setItem('tv_seg_proxy', 'http://你的服务器公网IP:8000')
```
4. 刷新页面

**切换回直连**：
```js
localStorage.removeItem('tv_seg_proxy')
```

## 八、保活（防止 Oracle 回收）

Oracle 会回收不活跃的免费实例。在服务器添加定时任务：

```bash
# 编辑 cron
crontab -e

# 添加（每 10 分钟请求一次健康接口，保持活跃）
*/10 * * * * curl -s http://localhost:8000/api/health > /dev/null
```

> ⚠️ Oracle 条款禁止"保活脚本"，有被封号风险。如果只是自己用，流量小，一般不会被回收。

## 常见问题

**Q: 连接超时？**
A: 检查安全组是否开放了 8000 端口，以及服务器防火墙（ufw/firewalld）。

**Q: 服务挂了？**
A: `pm2 logs kan-tv-proxy` 查看日志，`pm2 restart kan-tv-proxy` 重启。

**Q: 还是卡？**
A: 1) 确认代理地址配对了；2) 看 `?dbg=1` 调试浮层的 `via` 字段，应该显示代理服务器地址；3) 换个区域的服务器试试。

**Q: 能多个人用吗？**
A: Oracle 免费服务器带宽共享，通常能跑到几十 Mbps，支持 5-10 人同时看 1080p 没问题。
