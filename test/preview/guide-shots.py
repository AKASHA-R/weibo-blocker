#!/usr/bin/env python3
"""给 docs/user-guide.md 出配图：用无头 Chrome 截 test/preview/ 里的预览页（全部是虚构数据）。

用法（仓库根目录下）：
    python3 test/preview/guide-shots.py            # 出全部图到 docs/img/
    python3 test/preview/guide-shots.py panel review   # 只出指定的几张

需要：本机的 Google Chrome（路径可用环境变量 CHROME 指定）、Python 的 Pillow。

怎么做到不碰真实微博：脚本在 127.0.0.1 起一个只读的本地服务器，Chrome 带
--host-resolver-rules="MAP * 127.0.0.1" 启动，所有域名都解析到本机；再以
http://weibo.com:端口/… 打开页面（悬浮面板只在主机名是 weibo.com 时挂载）。
不带用户配置、不走代理，页面里会发请求的函数都换成了桩。

截图方式：目标页放进固定尺寸的 iframe（无头 Chrome 的 --window-size 不等于视口），
按 2 倍像素密度截整窗，再裁出 iframe 那一块。Chrome 写完文件不会自己退出，
所以轮询到文件写完就结束它的进程组。
"""
import html
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, 'docs', 'img')
CHROME = os.environ.get('CHROME', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
SCALE = 2
HARNESS = os.path.join(ROOT, 'test', 'preview', 'guide-shots.html')
PROFILE = '/u/2000000001'
DASH = '/test/preview/dashboard-preview.html'

# 名字 → (页面地址, 视口宽, 图高, 加载后要藏掉的选择器, 从页面顶部往下多少像素处开始裁——缺省 0)
SHOTS = {
    'overview':       (PROFILE + '#overview', 1100, 640, ''),
    'panel':          (PROFILE + '#panel', 252, 262, ''),
    'panel-running':  (PROFILE + '#panel-running', 252, 336, ''),
    'options':        (PROFILE + '#options', 460, 330, ''),
    'options-resume': (PROFILE + '#options-resume', 460, 290, ''),
    'review':         (PROFILE + '#review', 480, 500, ''),
    'liker':          (PROFILE + '#liker', 860, 290, ''),
    'queue-states':   (PROFILE + '#queue-states', 984, 462, ''),
    'dashboard':      (DASH + '#still,plain', 1100, 590, '#preview-ctl'),
    'dashboard-tasks':  (DASH + '#still,plain', 1100, 666, '#preview-ctl', 590),
    'dashboard-resume': (DASH + '#resume,still,plain', 1100, 646, '#preview-ctl', 590),
    'dashboard-retry':  (DASH + '#retry,plain', 1100, 108, '#preview-ctl'),
    'popup':          ('/popup.html', 292, 296, ''),
}

FRAME = '''<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="only light">
<body style="margin:0;background:#fff">
<iframe id="f" style="border:0;display:block;width:%(w)dpx;height:%(h)dpx" src="%(src)s"></iframe>
<script>
var hide = %(hide)s;
document.getElementById('f').addEventListener('load', function () {
  if (!hide) return;
  var d = this.contentDocument, s = d.createElement('style');
  s.textContent = hide + '{display:none!important}';
  d.head.appendChild(s);
});
</script>'''


ERRORS = []


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, *a):
        pass

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == '/__frame':
            q = urllib.parse.parse_qs(url.query)
            body = (FRAME % {'w': int(q['w'][0]), 'h': int(q['h'][0]), 'src': html.escape(q['src'][0], quote=True),
                             'hide': json.dumps(q.get('hide', [''])[0]).replace('<', '\\u003c')}).encode()
        elif url.path == '/__error':
            # 截图用页面的场景出错时来报一声（见 guide-shots.html 末尾），shoot() 据此判失败
            ERRORS.append(urllib.parse.parse_qs(url.query).get('msg', ['?'])[0])
            body = b''
        elif os.path.isfile(self.translate_path(url.path)):
            return super().do_GET()
        else:
            # 其余路径（/u/数字 这类个人主页路径）一律回截图用页面
            with open(HARNESS, 'rb') as f:
                body = f.read()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def shoot(name, port):
    src, w, h, hide = SHOTS[name][:4]
    top = SHOTS[name][4] if len(SHOTS[name]) > 4 else 0
    raw = os.path.join(tempfile.gettempdir(), 'wb-guide-shot-%s-%d.png' % (name, os.getpid()))
    if os.path.exists(raw):
        os.remove(raw)
    del ERRORS[:]
    prof = tempfile.mkdtemp(prefix='wb-guide-chrome-')
    url = 'http://weibo.com:%d/__frame?%s' % (port, urllib.parse.urlencode({'src': src, 'w': w, 'h': top + h, 'hide': hide}))
    cmd = [CHROME, '--headless=new', '--no-first-run', '--no-proxy-server', '--disable-background-networking',
           '--disable-component-update', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
           '--host-resolver-rules=MAP * 127.0.0.1', '--blink-settings=preferredColorScheme=1',
           '--hide-scrollbars', '--force-device-scale-factor=%d' % SCALE, '--virtual-time-budget=5000',
           '--user-data-dir=' + prof, '--window-size=%d,%d' % (max(w, 500), top + h + 120), '--screenshot=' + raw, url]
    # 时区固定成 UTC：看板预览页会显示「今天几点」，不把本机时区带进图里
    p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                         env=dict(os.environ, TZ='UTC'))
    try:
        last, stable, deadline = -1, 0, time.time() + 60
        while time.time() < deadline and stable < 3:
            time.sleep(0.4)
            size = os.path.getsize(raw) if os.path.exists(raw) else -1
            stable = stable + 1 if (size > 0 and size == last) else 0
            last = size
        if stable < 3:
            raise RuntimeError('%s：60 秒内没有出图' % name)
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):   # 已退出（macOS 上进程组只剩僵尸进程时报无权限）
            pass
        p.wait()
        shutil.rmtree(prof, ignore_errors=True)
    if ERRORS:
        os.remove(raw)
        raise RuntimeError('%s：页面报错：%s' % (name, ERRORS[0]))
    im = Image.open(raw).convert('RGB').crop((0, top * SCALE, w * SCALE, (top + h) * SCALE))
    dst = os.path.join(OUT, name + '.png')
    im.save(dst, optimize=True)
    os.remove(raw)
    print('%-18s %dx%d  %d KB' % (name, im.width, im.height, os.path.getsize(dst) // 1024))


def main():
    names = sys.argv[1:] or list(SHOTS)
    for n in names:
        if n not in SHOTS:
            sys.exit('没有这张图：%s（可选：%s）' % (n, '、'.join(SHOTS)))
    os.makedirs(OUT, exist_ok=True)
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        for n in names:   # 串行：并发或共用配置目录会悄悄少出图
            shoot(n, srv.server_address[1])
    finally:
        srv.shutdown()


if __name__ == '__main__':
    main()
