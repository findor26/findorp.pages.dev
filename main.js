/**
 * 高性能 3D坦克 监控类
 */
class OptimizedWatcher {
    constructor() {
        this.dom = {
            online: document.getElementById('v_online'),
            battle: document.getElementById('v_battle'),
            p4399: document.getElementById('v_4399')
        };
        this.state = { online: 0, battle: 0, p4399: 0 };
        this.config = {
            interval: 10000,
            errorInterval: 15000,
            /* 3dtank 冷启动要 2~3s，加上 /cors 代理的转发，2.5s 会直接 abort，导致数字一直是 --- */
            timeout: 9000
        };
        this.isRunning = true;
        this.start();
    }

    wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

    async start() {
        while (this.isRunning) {
            const startTime = performance.now();
            let isSuccess = false;
            try {
                const data = await this.fetchData();
                if (data) {
                    this.process(data);
                    isSuccess = true;
                }
            } catch (e) {
                console.warn("Monitor Polling Skipped:", e.message);
            }
            const duration = performance.now() - startTime;
            const targetWait = isSuccess ? this.config.interval : this.config.errorInterval;
            await this.wait(Math.max(0, targetWait - duration));
        }
    }

    async fetchData() {
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(), this.config.timeout);
        
        try {
            /* 3dtank 返回的 CORS 头是 "*, *"，浏览器会直接拒绝；改走 /cors/<url> 白名单代理 */
            const target = `https://3dtank.com/s/status.js?t=${Date.now()}`;
            const options = { signal: controller.signal, cache: 'no-store' };

            let response = await fetch(`/cors/${encodeURIComponent(target)}`, options);

            /* 个别环境会吃掉编码后的斜杠导致 404，退回查询参数写法 */
            if (response.status === 404) {
                response = await fetch(`/cors?url=${encodeURIComponent(target)}`, options);
            }
    
            /* 处理 502 Bad Gateway 或其他官方维护导致的服务器错误 */
            if (!response.ok) {
                console.warn(`官方接口可能正在维护: ${response.status}`);
                return null;
            }
    
            return await response.json();
        } catch (err) {
            /* 避免超时中断抛出异常导致控制台报错堆叠 */
            if (err.name === 'AbortError') return null;
            
            /* 捕获网络断开或其他不可预知的抓取失败 */
            console.error("数据抓取异常:", err);
            return null;
        } finally {
            clearTimeout(id);
        }
    }

    process(data) {
        if (!data || !data.nodes) return;
        let n_online = 0, n_battle = 0, n_4399 = 0;
        for (const key in data.nodes) {
            const node = data.nodes[key];
            n_online += (node.online || 0);
            n_battle += (node.inbattles || 0);
            if (node.partners?.my_4399_com) {
                n_4399 += node.partners.my_4399_com;
            }
        }
        this.renderIfChanged(n_online, n_battle, n_4399);
    }

    renderIfChanged(online, battle, p4399) {
        if (online !== this.state.online) {
            this.dom.online.textContent = online;
            this.triggerAnimation(this.dom.online);
            this.state.online = online;
        }
        if (battle !== this.state.battle) {
            this.dom.battle.textContent = battle;
            this.state.battle = battle;
        }
        if (p4399 !== this.state.p4399) {
            this.dom.p4399.textContent = p4399;
            this.state.p4399 = p4399;
        }
    }

    triggerAnimation(element) {
        /* 只用缩放 + 透明度，避免硬编码颜色在 MD3 深浅主题下失配 */
        element.animate([
            { transform: 'scale(1.06)', opacity: '0.55' },
            { transform: 'scale(1)', opacity: '1' }
        ], { duration: 200, easing: 'ease-out' });
    }
}

// 启动
document.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('v_online')) {
        new OptimizedWatcher();
    }
});

/* ---------------------------------------------------------------
 * 主题切换（Material Design 3，纯手写样式）
 * 主题由 <html data-theme="light|dark"> 驱动，
 * 颜色、状态层与图标全部来自 index.html 中的 MD3 设计令牌。
 * ------------------------------------------------------------- */
(function initTheme() {
    const root = document.documentElement;
    const toggle = document.getElementById('theme-toggle');
    const toggleIcon = document.getElementById('theme-toggle-icon');
    const metaThemeColor = document.getElementById('meta-theme-color');

    const THEME_COLOR = { light: '#006495', dark: '#00344f' };

    function applyTheme(theme) {
        const isDark = theme === 'dark';

        root.setAttribute('data-theme', isDark ? 'dark' : 'light');

        if (toggleIcon) toggleIcon.textContent = isDark ? 'light_mode' : 'dark_mode';

        if (toggle) {
            const label = isDark ? '切换到浅色模式' : '切换到深色模式';
            toggle.setAttribute('aria-label', label);
            toggle.title = label;
        }

        if (metaThemeColor) {
            metaThemeColor.setAttribute('content', isDark ? THEME_COLOR.dark : THEME_COLOR.light);
        }

        try { localStorage.setItem('theme', isDark ? 'dark' : 'light'); } catch (e) { /* 隐私模式下忽略 */ }
    }

    let saved = null;
    try { saved = localStorage.getItem('theme'); } catch (e) { /* 忽略 */ }

    const prefersDark = window.matchMedia
        && window.matchMedia('(prefers-color-scheme: dark)').matches;

    applyTheme(saved || (prefersDark ? 'dark' : 'light'));

    if (toggle) {
        toggle.addEventListener('click', () => {
            applyTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
        });
    }

    /* 跟随系统主题变化（用户未手动选择过时才跟随） */
    if (window.matchMedia) {
        const media = window.matchMedia('(prefers-color-scheme: dark)');
        const handler = (e) => {
            let chosen = null;
            try { chosen = localStorage.getItem('theme'); } catch (err) { /* 忽略 */ }
            if (!chosen || chosen === 'system') applyTheme(e.matches ? 'dark' : 'light');
        };
        if (media.addEventListener) media.addEventListener('change', handler);
        else if (media.addListener) media.addListener(handler);
    }
})();
