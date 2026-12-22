export function renderDashboardHtml(publicBaseUrl: string): string {
  const safeBase = publicBaseUrl.replace(/\/+$/g, '').replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex, nofollow" />
  <title>XIAOMAN FILE CENTER · 小满文件资产管理中心</title>
  <style>
    :root {
      --bg: #050914;
      --panel: #0d1425;
      --panel-elevated: #131c33;
      --border: rgba(148, 163, 184, 0.16);
      --border-strong: rgba(96, 165, 250, 0.42);
      --text: #f8fafc;
      --muted: #94a3b8;
      --subtle: #64748b;
      --primary: #3b82f6;
      --primary-hover: #2563eb;
      --success: #10b981;
      --warning: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background:
        radial-gradient(circle at 12% 0%, rgba(37, 99, 235, 0.16), transparent 42%),
        radial-gradient(circle at 88% 4%, rgba(16, 185, 129, 0.10), transparent 36%),
        var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      line-height: 1.5;
    }
    button, input, select {
      font: inherit;
      color: inherit;
    }
    .shell {
      max-width: 1320px;
      margin: 0 auto;
      padding: 24px 20px 64px;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 18px 22px;
      background: rgba(13, 20, 37, 0.88);
      border: 1px solid var(--border);
      border-radius: 18px;
      backdrop-filter: blur(12px);
      margin-bottom: 20px;
    }
    .brand-group {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .logo-mark {
      width: 40px;
      height: 40px;
      border-radius: 12px;
      background: linear-gradient(135deg, #2563eb, #06b6d4);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 16px;
      letter-spacing: 0.04em;
      box-shadow: 0 10px 24px rgba(37, 99, 235, 0.35);
    }
    .brand-title {
      font-size: 16px;
      font-weight: 700;
      letter-spacing: 0.06em;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .online-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 9px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.14);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.35);
    }
    .online-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 8px #10b981;
    }
    .brand-sub {
      font-size: 12px;
      color: var(--muted);
      margin-top: 2px;
    }
    .top-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 9px 14px;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel-elevated);
      cursor: pointer;
      transition: all 0.15s ease;
      text-decoration: none;
    }
    .btn:hover { border-color: var(--border-strong); transform: translateY(-1px); }
    .btn-primary {
      background: linear-gradient(135deg, var(--primary), var(--primary-hover));
      border-color: transparent;
      color: #fff;
    }
    .btn-danger {
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(239, 68, 68, 0.36);
      color: #fca5a5;
    }
    .btn-sm {
      padding: 5px 10px;
      font-size: 12px;
      border-radius: 8px;
    }

    /* KPI Grid */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .kpi-card {
      background: rgba(13, 20, 37, 0.85);
      border: 1px solid var(--border);
      border-radius: 15px;
      padding: 15px 16px;
      cursor: pointer;
      text-align: left;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .kpi-card:hover, .kpi-card.active {
      border-color: var(--border-strong);
      background: rgba(19, 28, 51, 0.96);
    }
    .kpi-label {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 6px;
      display: block;
    }
    .kpi-value {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .kpi-foot {
      font-size: 11px;
      color: var(--subtle);
      margin-top: 4px;
    }

    /* Filter Bar */
    .filter-panel {
      display: grid;
      grid-template-columns: 2fr repeat(4, 1fr);
      gap: 10px;
      padding: 14px;
      background: rgba(13, 20, 37, 0.85);
      border: 1px solid var(--border);
      border-radius: 15px;
      margin-bottom: 18px;
    }
    .input, .select {
      width: 100%;
      padding: 9px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: #070d1c;
      font-size: 13px;
      outline: none;
    }
    .input:focus, .select:focus {
      border-color: var(--primary);
    }

    /* Main Table & Mobile Cards */
    .list-panel {
      background: rgba(13, 20, 37, 0.88);
      border: 1px solid var(--border);
      border-radius: 18px;
      overflow: hidden;
    }
    .list-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 20px;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
      color: var(--muted);
    }
    .table-wrap { width: 100%; overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th {
      text-align: left;
      padding: 12px 18px;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      background: rgba(7, 13, 28, 0.55);
    }
    td {
      padding: 14px 18px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.08);
      vertical-align: middle;
    }
    tr:hover td { background: rgba(30, 41, 59, 0.28); }
    .file-title {
      font-weight: 600;
      color: #fff;
      word-break: break-all;
      cursor: pointer;
    }
    .file-title:hover { color: #60a5fa; }
    .file-sub {
      font-size: 11px;
      color: var(--subtle);
      margin-top: 3px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
    }
    .fmt-docx { background: rgba(37, 99, 235, 0.18); color: #93c5fd; border: 1px solid rgba(37, 99, 235, 0.4); }
    .fmt-pdf { background: rgba(220, 38, 38, 0.18); color: #fca5a5; border: 1px solid rgba(220, 38, 38, 0.4); }
    .fmt-pptx { background: rgba(234, 88, 12, 0.18); color: #fdba74; border: 1px solid rgba(234, 88, 12, 0.4); }
    .fmt-xlsx { background: rgba(22, 163, 74, 0.18); color: #86efac; border: 1px solid rgba(22, 163, 74, 0.4); }
    .fmt-other { background: rgba(100, 116, 139, 0.2); color: #cbd5e1; border: 1px solid rgba(100, 116, 139, 0.4); }

    .st-active { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .st-processing { background: rgba(59, 130, 246, 0.16); color: #93c5fd; }
    .st-expired { background: rgba(245, 158, 11, 0.16); color: #fcd34d; }
    .st-deleted { background: rgba(239, 68, 68, 0.15); color: #fca5a5; }

    .row-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .empty-box {
      padding: 52px 20px;
      text-align: center;
      color: var(--muted);
      font-size: 14px;
    }

    /* Slide-over Drawer */
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.72);
      backdrop-filter: blur(4px);
      display: none;
      justify-content: flex-end;
      z-index: 50;
    }
    .drawer-backdrop.open { display: flex; }
    .drawer {
      width: 100%;
      max-width: 600px;
      height: 100%;
      background: #0b1222;
      border-left: 1px solid var(--border);
      padding: 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .drawer-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    .section-card {
      background: rgba(19, 28, 51, 0.65);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    .section-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      font-size: 12px;
    }
    .kv-item span { color: var(--muted); display: block; font-size: 11px; }
    .kv-item strong { color: #e2e8f0; word-break: break-all; }
    .mono-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      background: #050914;
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 9px 11px;
      word-break: break-all;
      color: #cbd5e1;
      margin-top: 6px;
    }
    .share-banner {
      margin-top: 12px;
      padding: 12px;
      border-radius: 10px;
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.38);
      font-size: 12px;
    }
    .mini-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 240px;
      overflow-y: auto;
    }
    .mini-item {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      border-radius: 10px;
      background: rgba(5, 9, 20, 0.65);
      border: 1px solid var(--border);
      font-size: 12px;
    }

    /* Auth Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.78);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 60;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 440px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 24px;
    }
    .toast {
      position: fixed;
      bottom: 22px;
      right: 22px;
      padding: 11px 16px;
      border-radius: 11px;
      background: #1e293b;
      border: 1px solid var(--border-strong);
      font-size: 13px;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      display: none;
      z-index: 80;
    }
    .toast.show { display: block; }

    @media (max-width: 1024px) {
      .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .filter-panel { grid-template-columns: 1fr 1fr; }
    }
    @media (max-width: 680px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .filter-panel { grid-template-columns: 1fr; }
      thead { display: none; }
      table, tbody, tr, td { display: block; width: 100%; }
      tr { padding: 12px 16px; border-bottom: 1px solid var(--border); }
      td { padding: 5px 0; border: none; }
    }
  </style>
</head>
<body data-public-base="${safeBase}">
  <div class="shell">
    <header class="topbar">
      <div class="brand-group">
        <div class="logo-mark">XM</div>
        <div>
          <div class="brand-title">
            <span>XIAOMAN FILE CENTER</span>
            <span class="online-pill"><span class="online-dot"></span>在线</span>
          </div>
          <div class="brand-sub">Private R2 · D1 Metadata · SHA-256 · 7-Day Lifecycle Governance</div>
        </div>
      </div>
      <div class="top-actions">
        <button class="btn" id="btnAuthConfig" type="button">凭证设置</button>
        <button class="btn" id="btnUploadOpen" type="button">上传交付文件</button>
        <button class="btn" id="btnRunCleanup" type="button">执行过期清理</button>
        <button class="btn btn-primary" id="btnRefresh" type="button">刷新列表</button>
      </div>
    </header>

    <section class="kpi-grid" id="kpiGrid">
      <button class="kpi-card active" data-status="" type="button">
        <span class="kpi-label">全部文件</span>
        <div class="kpi-value" id="kpiTotal">0</div>
        <div class="kpi-foot" id="kpiBytes">0 B 托管容量</div>
      </button>
      <button class="kpi-card" data-status="active" type="button">
        <span class="kpi-label">有效文件</span>
        <div class="kpi-value" id="kpiActive" style="color:#34d399">0</div>
        <div class="kpi-foot">7 天保护期内</div>
      </button>
      <button class="kpi-card" data-status="sharing" type="button">
        <span class="kpi-label">分享中的文件</span>
        <div class="kpi-value" id="kpiShares" style="color:#60a5fa">0</div>
        <div class="kpi-foot" id="kpiDownloads">累计 0 次授权下载</div>
      </button>
      <button class="kpi-card" data-status="processing" type="button">
        <span class="kpi-label">正在处理</span>
        <div class="kpi-value" id="kpiProcessing">0</div>
        <div class="kpi-foot">生成 / 质检中</div>
      </button>
      <button class="kpi-card" data-status="expired" type="button">
        <span class="kpi-label">已过期</span>
        <div class="kpi-value" id="kpiExpired" style="color:#fcd34d">0</div>
        <div class="kpi-foot">已阻断新授权</div>
      </button>
      <button class="kpi-card" data-status="deleted" type="button">
        <span class="kpi-label">已删除</span>
        <div class="kpi-value" id="kpiDeleted" style="color:#fca5a5">0</div>
        <div class="kpi-foot">保留审计流水</div>
      </button>
    </section>

    <section class="filter-panel">
      <input class="input" id="filterSearch" type="search" placeholder="搜索文件名、文件 ID、SHA-256 或所属任务 ID..." />
      <select class="select" id="filterFormat">
        <option value="">全部文件类型</option>
        <option value="docx">WORD (.docx)</option>
        <option value="pdf">PDF (.pdf)</option>
        <option value="pptx">POWERPOINT (.pptx)</option>
        <option value="xlsx">EXCEL (.xlsx)</option>
        <option value="other">其他类型</option>
      </select>
      <select class="select" id="filterStatus">
        <option value="">全部状态</option>
        <option value="active">有效文件</option>
        <option value="sharing">分享中的文件</option>
        <option value="processing">正在处理</option>
        <option value="expired">已过期</option>
        <option value="deleted">已删除</option>
      </select>
      <select class="select" id="filterSource">
        <option value="">全部创建来源</option>
        <option value="qq_c2c">QQ 私聊</option>
        <option value="qq_group">QQ 群聊</option>
        <option value="dashboard">文件中心上传</option>
        <option value="api">Agent / API</option>
      </select>
      <select class="select" id="filterSort">
        <option value="created_at:desc">最近生成优先</option>
        <option value="created_at:asc">最早生成优先</option>
        <option value="size_bytes:desc">文件从大到小</option>
        <option value="expires_at:asc">即将过期优先</option>
      </select>
    </section>

    <section class="list-panel">
      <div class="list-header">
        <span id="listSummary">正在加载文件资产列表...</span>
        <div style="display:flex; gap:8px;">
          <button class="btn btn-sm" id="btnPrevPage" type="button">上一页</button>
          <button class="btn btn-sm" id="btnNextPage" type="button">下一页</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>文件名称 / SHA-256</th>
              <th>类型 / 大小</th>
              <th>状态 / 分享</th>
              <th>来源 / 所属任务</th>
              <th>剩余有效期</th>
              <th>快捷操作</th>
            </tr>
          </thead>
          <tbody id="fileTableBody">
            <tr><td colspan="6" class="empty-box">请输入管理凭证以加载私有文件资产</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>

  <!-- Slide-over File Detail Drawer -->
  <div class="drawer-backdrop" id="detailDrawerBackdrop">
    <aside class="drawer" id="detailDrawer">
      <div class="drawer-head">
        <div>
          <span class="badge fmt-other" id="detailFormatBadge">FILE</span>
          <h2 id="detailFilename" style="font-size:18px; margin-top:8px; word-break:break-all;">-</h2>
        </div>
        <button class="btn btn-sm" id="btnCloseDrawer" type="button">关闭</button>
      </div>

      <div class="section-card">
        <div class="section-title">
          <span>文件元数据与完整性校验</span>
          <button class="btn btn-sm" id="btnCopySha" type="button">复制 SHA-256</button>
        </div>
        <div class="kv-grid" id="detailMetaGrid"></div>
        <div class="mono-box" id="detailShaBox">-</div>
        <div class="mono-box" id="detailStorageKeyBox" style="color:#94a3b8">-</div>
      </div>

      <div class="section-card">
        <div class="section-title"><span>分享链接签发与控制</span></div>
        <div style="display:grid; grid-template-columns:1fr 1fr auto; gap:8px;">
          <select class="select" id="shareTtlSelect">
            <option value="3600">链接有效 1 小时</option>
            <option value="86400" selected>链接有效 24 小时</option>
            <option value="259200">链接有效 3 天</option>
            <option value="604800">链接有效 7 天</option>
          </select>
          <select class="select" id="shareMaxSelect">
            <option value="">不限下载次数</option>
            <option value="1">限 1 次下载</option>
            <option value="5">限 5 次下载</option>
            <option value="20">限 20 次下载</option>
          </select>
          <button class="btn btn-primary" id="btnCreateShare" type="button">生成下载链接</button>
        </div>
        <div id="latestIssuedShareBox"></div>
        <div class="mini-list" id="detailSharesList" style="margin-top:12px;"></div>
      </div>

      <div class="section-card">
        <div class="section-title"><span>生命周期与危险操作</span></div>
        <div style="display:flex; flex-wrap:wrap; gap:8px;">
          <button class="btn btn-sm" id="btnExtend24h" type="button">延长 24 小时</button>
          <button class="btn btn-sm" id="btnExtend7d" type="button">延长 7 天</button>
          <button class="btn btn-sm btn-danger" id="btnDeleteFile" type="button">删除并撤销所有链接</button>
        </div>
      </div>

      <div class="section-card">
        <div class="section-title"><span>文件版本记录 (Versions)</span></div>
        <div class="mini-list" id="detailVersionsList"></div>
      </div>

      <div class="section-card">
        <div class="section-title"><span>下载与访问审计流水 (Audit Events)</span></div>
        <div class="mini-list" id="detailEventsList"></div>
      </div>
    </aside>
  </div>

  <!-- Auth Token Modal -->
  <div class="modal-backdrop" id="authModal">
    <div class="modal">
      <h3 style="font-size:17px; margin-bottom:8px;">连接小满文件中心</h3>
      <p style="font-size:12px; color:var(--muted); margin-bottom:16px;">
        请输入管理员访问密钥 (<code>DASHBOARD_ADMIN_TOKEN</code>) 或受限服务密钥。凭证仅保存在当前浏览器会话内存中。
      </p>
      <input class="input" id="authTokenInput" type="password" placeholder="Bearer 访问密钥..." style="margin-bottom:10px;" />
      <input class="input" id="authOwnerInput" type="text" placeholder="可选：按指定 Owner ID 视角过滤 (如 qq:29644)" style="margin-bottom:16px;" />
      <div style="display:flex; justify-content:flex-end; gap:8px;">
        <button class="btn" id="btnAuthCancel" type="button">取消</button>
        <button class="btn btn-primary" id="btnAuthSave" type="button">连接并加载</button>
      </div>
    </div>
  </div>

  <!-- Upload Modal -->
  <div class="modal-backdrop" id="uploadModal">
    <div class="modal">
      <h3 style="font-size:17px; margin-bottom:8px;">上传文件至私有 R2</h3>
      <p style="font-size:12px; color:var(--muted); margin-bottom:14px;">
        文件将以随机 UUID 对象键私有存储，默认保留 7 天并自动校验 SHA-256。
      </p>
      <input class="input" id="uploadOwnerInput" type="text" placeholder="归属人 ID (默认 dashboard:admin)" value="dashboard:admin" style="margin-bottom:10px;" />
      <input class="input" id="uploadFileInput" type="file" style="margin-bottom:16px;" />
      <div style="display:flex; justify-content:flex-end; gap:8px;">
        <button class="btn" id="btnUploadCancel" type="button">取消</button>
        <button class="btn btn-primary" id="btnUploadSubmit" type="button">立即上传并签发链接</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toastBox"></div>

  <script>
    (() => {
      const state = {
        token: sessionStorage.getItem('xm_delivery_token') || '',
        ownerId: sessionStorage.getItem('xm_delivery_owner') || '',
        offset: 0,
        limit: 20,
        total: 0,
        currentFile: null,
      };

      const $ = (id) => document.getElementById(id);
      const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));

      function showToast(msg) {
        const el = $('toastBox');
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(showToast._t);
        showToast._t = setTimeout(() => el.classList.remove('show'), 3200);
      }

      function fmtBytes(b) {
        const n = Number(b) || 0;
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
        return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
      }

      function fmtTime(ts) {
        if (!ts) return '-';
        return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false });
      }

      function fmtRemaining(expiresAt, status) {
        if (status === 'deleted') return '已删除';
        const diff = Number(expiresAt) - Date.now();
        if (diff <= 0 || status === 'expired') return '已到期';
        const mins = Math.floor(diff / 60000);
        if (mins < 60) return mins + ' 分钟';
        const hrs = Math.floor(mins / 60);
        if (hrs < 48) return hrs + ' 小时';
        return Math.floor(hrs / 24) + ' 天 ' + (hrs % 24) + ' 小时';
      }

      function fmtBadgeClass(fmt) {
        const f = String(fmt || '').toLowerCase();
        return ['docx', 'pdf', 'pptx', 'xlsx'].includes(f) ? 'fmt-' + f : 'fmt-other';
      }

      function statusLabel(st) {
        switch (st) {
          case 'active': return ['有效', 'st-active'];
          case 'processing': return ['正在处理', 'st-processing'];
          case 'expired': return ['已过期', 'st-expired'];
          case 'deleted': return ['已删除', 'st-deleted'];
          default: return [st, 'fmt-other'];
        }
      }

      async function apiFetch(path, opts = {}) {
        if (!state.token) {
          $('authModal').classList.add('open');
          throw new Error('请先配置访问密钥');
        }
        const headers = new Headers(opts.headers || {});
        headers.set('Authorization', 'Bearer ' + state.token);
        if (state.ownerId && !headers.has('X-Owner-Id')) {
          headers.set('X-Owner-Id', state.ownerId);
        }
        const res = await fetch(path, { ...opts, headers });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          $('authModal').classList.add('open');
          throw new Error(data.message || '访问凭证无效');
        }
        if (!res.ok) {
          throw new Error(data.message || ('请求失败 HTTP ' + res.status));
        }
        return data;
      }

      async function loadOverviewAndList() {
        if (!state.token) {
          $('authModal').classList.add('open');
          return;
        }
        try {
          const ownerQuery = state.ownerId ? ('?ownerId=' + encodeURIComponent(state.ownerId)) : '';
          const ovResp = await apiFetch('/api/overview' + ownerQuery);
          const ov = ovResp.overview;
          $('kpiTotal').textContent = ov.totalFiles;
          $('kpiActive').textContent = ov.activeFiles;
          $('kpiShares').textContent = ov.activeShares;
          $('kpiProcessing').textContent = ov.processingFiles;
          $('kpiExpired').textContent = ov.expiredFiles;
          $('kpiDeleted').textContent = ov.deletedFiles;
          $('kpiBytes').textContent = fmtBytes(ov.totalBytes) + ' 托管容量';
          $('kpiDownloads').textContent = '累计 ' + ov.totalDownloads + ' 次授权下载';

          const params = new URLSearchParams();
          params.set('limit', String(state.limit));
          params.set('offset', String(state.offset));
          if (state.ownerId) params.set('ownerId', state.ownerId);
          const search = $('filterSearch').value.trim();
          const format = $('filterFormat').value;
          const status = $('filterStatus').value;
          const source = $('filterSource').value;
          const [sortBy, sortOrder] = $('filterSort').value.split(':');
          if (search) params.set('search', search);
          if (format) params.set('format', format);
          if (status) params.set('status', status);
          if (source) params.set('sourceChannel', source);
          if (sortBy) params.set('sortBy', sortBy);
          if (sortOrder) params.set('sortOrder', sortOrder);

          const listResp = await apiFetch('/api/files?' + params.toString());
          state.total = listResp.total;
          $('listSummary').textContent = '共 ' + listResp.total + ' 个文件资产 · 当前显示第 ' +
            (listResp.items.length ? state.offset + 1 : 0) + '–' + (state.offset + listResp.items.length) + ' 项';

          renderTable(listResp.items);
        } catch (err) {
          showToast(err.message || '加载失败');
        }
      }

      function renderTable(items) {
        const tbody = $('fileTableBody');
        if (!items || items.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="empty-box">暂无符合筛选条件的文件记录</td></tr>';
          return;
        }
        tbody.innerHTML = items.map((item) => {
          const [stText, stCls] = statusLabel(item.effectiveStatus);
          const shareCount = Number(item.activeShareCount || 0);
          const dlCount = Number(item.totalDownloads || 0);
          return '<tr data-file-id="' + esc(item.id) + '">' +
            '<td>' +
              '<div class="file-title" data-action="detail" data-id="' + esc(item.id) + '">' + esc(item.filename) + '</div>' +
              '<div class="file-sub">SHA-256: ' + esc(item.sha256.slice(0, 20)) + '… · v' + esc(item.currentVersion) + '</div>' +
            '</td>' +
            '<td>' +
              '<span class="badge ' + fmtBadgeClass(item.format) + '">' + esc(String(item.format).toUpperCase()) + '</span>' +
              '<div style="font-size:12px; color:var(--muted); margin-top:4px;">' + fmtBytes(item.sizeBytes) + '</div>' +
            '</td>' +
            '<td>' +
              '<span class="badge ' + stCls + '">' + stText + '</span>' +
              '<div style="font-size:11px; color:var(--muted); margin-top:4px;">活跃分享 ' + shareCount + ' · 下载 ' + dlCount + '</div>' +
            '</td>' +
            '<td>' +
              '<div style="font-size:12px;">' + esc(item.sourceChannel) + ' · ' + esc(item.ownerId) + '</div>' +
              '<div class="file-sub">' + esc(item.taskId || item.id) + '</div>' +
            '</td>' +
            '<td style="font-size:12px;">' +
              '<div>' + esc(fmtRemaining(item.expiresAt, item.effectiveStatus)) + '</div>' +
              '<div style="font-size:11px; color:var(--subtle);">' + esc(fmtTime(item.createdAt)) + '</div>' +
            '</td>' +
            '<td>' +
              '<div class="row-actions">' +
                '<button class="btn btn-sm" data-action="detail" data-id="' + esc(item.id) + '" type="button">详情</button>' +
                (item.effectiveStatus === 'active'
                  ? '<button class="btn btn-sm btn-primary" data-action="quick-share" data-id="' + esc(item.id) + '" type="button">新链接</button>'
                  : '') +
                (item.effectiveStatus !== 'deleted'
                  ? '<button class="btn btn-sm btn-danger" data-action="delete" data-id="' + esc(item.id) + '" type="button">删除</button>'
                  : '') +
              '</div>' +
            '</td>' +
          '</tr>';
        }).join('');
      }

      async function openFileDetail(fileId, highlightShare = null) {
        try {
          const detail = await apiFetch('/api/files/' + encodeURIComponent(fileId));
          const f = detail.file;
          state.currentFile = f;
          const [stText] = statusLabel(f.effectiveStatus);

          const badge = $('detailFormatBadge');
          badge.className = 'badge ' + fmtBadgeClass(f.format);
          badge.textContent = String(f.format).toUpperCase() + ' · ' + stText;
          $('detailFilename').textContent = f.filename;
          $('detailShaBox').textContent = 'SHA-256: ' + f.sha256;
          $('detailStorageKeyBox').textContent = 'Private R2 Object Key: ' + f.storageKey;

          $('detailMetaGrid').innerHTML = [
            ['文件 ID', f.id],
            ['归属用户', f.ownerId],
            ['文件大小', fmtBytes(f.sizeBytes)],
            ['当前版本', 'v' + f.currentVersion],
            ['创建来源', f.sourceChannel + (f.taskId ? ' / ' + f.taskId : '')],
            ['创建时间', fmtTime(f.createdAt)],
            ['文件到期时间', fmtTime(f.expiresAt)],
            ['剩余有效期', fmtRemaining(f.expiresAt, f.effectiveStatus)],
          ].map(([k, v]) => '<div class="kv-item"><span>' + esc(k) + '</span><strong>' + esc(v) + '</strong></div>').join('');

          if (highlightShare) {
            $('latestIssuedShareBox').innerHTML =
              '<div class="share-banner">' +
                '<div style="font-weight:600; color:#34d399; margin-bottom:6px;">已签发新 256-bit 下载入口（明文仅展示本次）：</div>' +
                '<div class="mono-box" style="margin-bottom:8px;">' + esc(highlightShare.sharePageUrl) + '</div>' +
                '<div style="display:flex; gap:8px;">' +
                  '<button class="btn btn-sm btn-primary" id="btnCopyIssuedUrl" type="button">复制分享链接</button>' +
                  '<a class="btn btn-sm" href="' + esc(highlightShare.sharePageUrl) + '" target="_blank" rel="noopener noreferrer">打开下载页</a>' +
                '</div>' +
              '</div>';
            const copyBtn = $('btnCopyIssuedUrl');
            if (copyBtn) {
              copyBtn.onclick = () => {
                navigator.clipboard?.writeText(highlightShare.sharePageUrl);
                showToast('已复制下载入口链接');
              };
            }
          } else {
            $('latestIssuedShareBox').innerHTML = '';
          }

          $('detailSharesList').innerHTML = detail.shares.length === 0
            ? '<div style="font-size:12px; color:var(--subtle);">暂无分享链接记录</div>'
            : detail.shares.map((s) => {
                const statusTag = s.revokedAt
                  ? '<span style="color:#fca5a5;">已撤销</span>'
                  : (s.isActive ? '<span style="color:#34d399;">有效</span>' : '<span style="color:#fcd34d;">已过期/超限</span>');
                const limitStr = s.maxDownloads !== null ? (s.downloadCount + ' / ' + s.maxDownloads + ' 次') : (s.downloadCount + ' 次 (不限)');
                return '<div class="mini-item">' +
                  '<div>' +
                    '<div><strong>Token 前缀: ' + esc(s.tokenPrefix) + '…</strong> · ' + statusTag + '</div>' +
                    '<div style="color:var(--muted); font-size:11px;">已授权 ' + esc(limitStr) + ' · 到期 ' + esc(fmtTime(s.expiresAt)) + '</div>' +
                  '</div>' +
                  (!s.revokedAt
                    ? '<button class="btn btn-sm btn-danger" data-revoke-share="' + esc(s.id) + '" type="button">撤销</button>'
                    : '') +
                '</div>';
              }).join('');

          $('detailVersionsList').innerHTML = detail.versions.map((v) =>
            '<div class="mini-item">' +
              '<div><strong>v' + esc(v.version) + '</strong> · ' + fmtBytes(v.sizeBytes) + ' · ' + esc(v.changeSummary || '') +
              '<div style="font-size:11px; color:var(--subtle); font-family:monospace;">' + esc(v.sha256.slice(0, 32)) + '…</div></div>' +
              '<span style="color:var(--muted); font-size:11px;">' + esc(fmtTime(v.createdAt)) + '</span>' +
            '</div>'
          ).join('');

          $('detailEventsList').innerHTML = detail.events.length === 0
            ? '<div style="font-size:12px; color:var(--subtle);">暂无访问与下载审计事件</div>'
            : detail.events.map((ev) =>
                '<div class="mini-item">' +
                  '<div><strong>' + esc(ev.eventType) + '</strong> (HTTP ' + esc(ev.httpStatus) + ') · ' + esc(ev.clientHint) +
                  '<div style="font-size:11px; color:var(--subtle);">IP Hash: ' + esc(ev.ipHash.slice(0, 16)) + '… · ' + esc(ev.detail || '') + '</div></div>' +
                  '<span style="color:var(--muted); font-size:11px;">' + esc(fmtTime(ev.createdAt)) + '</span>' +
                '</div>'
              ).join('');

          $('detailDrawerBackdrop').classList.add('open');
        } catch (err) {
          showToast(err.message || '加载详情失败');
        }
      }

      // Event bindings
      $('btnAuthConfig').onclick = () => {
        $('authTokenInput').value = state.token;
        $('authOwnerInput').value = state.ownerId;
        $('authModal').classList.add('open');
      };
      $('btnAuthCancel').onclick = () => $('authModal').classList.remove('open');
      $('btnAuthSave').onclick = () => {
        state.token = $('authTokenInput').value.trim();
        state.ownerId = $('authOwnerInput').value.trim();
        sessionStorage.setItem('xm_delivery_token', state.token);
        sessionStorage.setItem('xm_delivery_owner', state.ownerId);
        $('authModal').classList.remove('open');
        state.offset = 0;
        loadOverviewAndList();
      };

      $('btnUploadOpen').onclick = () => $('uploadModal').classList.add('open');
      $('btnUploadCancel').onclick = () => $('uploadModal').classList.remove('open');
      $('btnUploadSubmit').onclick = async () => {
        const fileInput = $('uploadFileInput');
        if (!fileInput.files || !fileInput.files[0]) {
          showToast('请先选择要上传的文件');
          return;
        }
        const form = new FormData();
        form.append('file', fileInput.files[0]);
        form.append('metadata', JSON.stringify({
          ownerId: $('uploadOwnerInput').value.trim() || 'dashboard:admin',
          sourceChannel: 'dashboard',
          autoCreateShare: { ttlSeconds: 86400 }
        }));
        try {
          const res = await apiFetch('/api/files', { method: 'POST', body: form });
          $('uploadModal').classList.remove('open');
          fileInput.value = '';
          showToast('上传成功并已创建分享链接');
          await loadOverviewAndList();
          await openFileDetail(res.file.id, res.share || null);
        } catch (err) {
          showToast(err.message || '上传失败');
        }
      };

      $('btnRunCleanup').onclick = async () => {
        try {
          const res = await apiFetch('/api/maintenance/cleanup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          showToast('清理完成：过期标记 ' + res.report.newlyExpiredArtifacts + ' 项，物理清理 ' + res.report.deletedObjects + ' 项');
          loadOverviewAndList();
        } catch (err) {
          showToast(err.message);
        }
      };

      $('btnRefresh').onclick = () => loadOverviewAndList();
      $('btnCloseDrawer').onclick = () => $('detailDrawerBackdrop').classList.remove('open');
      $('detailDrawerBackdrop').onclick = (e) => {
        if (e.target === $('detailDrawerBackdrop')) $('detailDrawerBackdrop').classList.remove('open');
      };

      $('kpiGrid').onclick = (e) => {
        const card = e.target.closest('.kpi-card');
        if (!card) return;
        document.querySelectorAll('.kpi-card').forEach((el) => el.classList.remove('active'));
        card.classList.add('active');
        $('filterStatus').value = card.dataset.status || '';
        state.offset = 0;
        loadOverviewAndList();
      };

      ['filterFormat', 'filterStatus', 'filterSource', 'filterSort'].forEach((id) => {
        $(id).onchange = () => { state.offset = 0; loadOverviewAndList(); };
      });
      let searchTimer;
      $('filterSearch').oninput = () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { state.offset = 0; loadOverviewAndList(); }, 280);
      };

      $('btnPrevPage').onclick = () => {
        if (state.offset > 0) {
          state.offset = Math.max(0, state.offset - state.limit);
          loadOverviewAndList();
        }
      };
      $('btnNextPage').onclick = () => {
        if (state.offset + state.limit < state.total) {
          state.offset += state.limit;
          loadOverviewAndList();
        }
      };

      $('fileTableBody').onclick = async (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'detail') {
          openFileDetail(id);
        } else if (action === 'quick-share') {
          try {
            const res = await apiFetch('/api/files/' + encodeURIComponent(id) + '/shares', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttlSeconds: 86400 })
            });
            navigator.clipboard?.writeText(res.share.sharePageUrl);
            showToast('新分享链接已生成并复制');
            loadOverviewAndList();
            openFileDetail(id, res.share);
          } catch (err) {
            showToast(err.message);
          }
        } else if (action === 'delete') {
          if (!confirm('确认删除该文件并立即撤销其所有下载链接？')) return;
          try {
            await apiFetch('/api/files/' + encodeURIComponent(id), { method: 'DELETE' });
            showToast('文件已删除且所有分享已撤销');
            loadOverviewAndList();
          } catch (err) {
            showToast(err.message);
          }
        }
      };

      $('btnCopySha').onclick = () => {
        if (state.currentFile) {
          navigator.clipboard?.writeText(state.currentFile.sha256);
          showToast('已复制 SHA-256 校验值');
        }
      };

      $('btnCreateShare').onclick = async () => {
        if (!state.currentFile) return;
        const ttlSeconds = Number($('shareTtlSelect').value) || 86400;
        const maxVal = $('shareMaxSelect').value;
        const maxDownloads = maxVal ? Number(maxVal) : null;
        try {
          const res = await apiFetch('/api/files/' + encodeURIComponent(state.currentFile.id) + '/shares', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttlSeconds, maxDownloads })
          });
          navigator.clipboard?.writeText(res.share.sharePageUrl);
          showToast('已生成并复制分享下载链接');
          loadOverviewAndList();
          openFileDetail(state.currentFile.id, res.share);
        } catch (err) {
          showToast(err.message);
        }
      };

      $('detailSharesList').onclick = async (e) => {
        const btn = e.target.closest('[data-revoke-share]');
        if (!btn || !state.currentFile) return;
        const shareId = btn.dataset.revokeShare;
        try {
          await apiFetch('/api/shares/id/' + encodeURIComponent(shareId) + '/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'dashboard_manual_revoke' })
          });
          showToast('该分享链接已立即撤销');
          loadOverviewAndList();
          openFileDetail(state.currentFile.id);
        } catch (err) {
          showToast(err.message);
        }
      };

      $('btnExtend24h').onclick = async () => {
        if (!state.currentFile) return;
        try {
          await apiFetch('/api/files/' + encodeURIComponent(state.currentFile.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extendSeconds: 86400 })
          });
          showToast('文件有效期已延长 24 小时');
          loadOverviewAndList();
          openFileDetail(state.currentFile.id);
        } catch (err) {
          showToast(err.message);
        }
      };

      $('btnExtend7d').onclick = async () => {
        if (!state.currentFile) return;
        try {
          await apiFetch('/api/files/' + encodeURIComponent(state.currentFile.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extendSeconds: 604800 })
          });
          showToast('文件有效期已延长 7 天');
          loadOverviewAndList();
          openFileDetail(state.currentFile.id);
        } catch (err) {
          showToast(err.message);
        }
      };

      $('btnDeleteFile').onclick = async () => {
        if (!state.currentFile) return;
        if (!confirm('确认永久删除该存储对象并撤销所有关联分享链接？')) return;
        try {
          await apiFetch('/api/files/' + encodeURIComponent(state.currentFile.id), { method: 'DELETE' });
          showToast('文件已删除');
          $('detailDrawerBackdrop').classList.remove('open');
          loadOverviewAndList();
        } catch (err) {
          showToast(err.message);
        }
      };

      if (state.token) {
        loadOverviewAndList();
      } else {
        $('authModal').classList.add('open');
      }
    })();
  </script>
</body>
</html>`;
}
