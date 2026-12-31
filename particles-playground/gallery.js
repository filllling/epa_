import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8';

const PASSCODE_STORAGE_KEY = 'epa-upload-passcode';
const NICKNAME_STORAGE_KEY = 'epa-comment-nickname';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const nowY = new Date().getFullYear();
  return d.getFullYear() === nowY ? `${mm}/${dd} ${hh}:${mi}` : `${d.getFullYear()}/${mm}/${dd}`;
}

function avatarTone(name) {
  const palette = ['#3d4a5c', '#5c463d', '#3e564a', '#53425c', '#5c523b', '#3b525c'];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

/**
 * Google Photos / Flickr 风格等高行算法（不裁剪、不重叠、满宽对齐）
 */
function computeJustifiedRows(items, containerWidth, targetHeight, gap) {
  if (!items.length || containerWidth <= 0) return [];
  const rows = [];
  let row = [];
  let sumAR = 0;
  const maxPerRow = containerWidth < 460 ? 3 : (containerWidth < 840 ? 4 : 5);

  const ratioOf = (item) => {
    const w = Number(item.width) || 4;
    const h = Number(item.height) || 3;
    return Math.max(0.56, Math.min(2.2, w / h));
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const ar = ratioOf(item);
    row.push({ item, ar });
    sumAR += ar;

    const totalGap = (row.length - 1) * gap;
    const projectedW = sumAR * targetHeight + totalGap;
    if (projectedW >= containerWidth || row.length >= maxPerRow) {
      const exactH = Math.max(96, Math.min(targetHeight * 1.45, (containerWidth - totalGap) / sumAR));
      rows.push({
        height: exactH,
        items: row.map((r) => ({ item: r.item, width: r.ar * exactH, height: exactH })),
      });
      row = [];
      sumAR = 0;
    }
  }

  // 处理最后一行：不强行拉爆单张图，保持自然比例
  if (row.length > 0) {
    const totalGap = (row.length - 1) * gap;
    const naturalW = sumAR * targetHeight + totalGap;
    let h = targetHeight;
    if (naturalW > containerWidth) {
      h = (containerWidth - totalGap) / sumAR;
    } else if (naturalW / containerWidth > 0.72) {
      // 若已接近满行（>72%），温和拉齐边缘
      h = Math.min(targetHeight * 1.18, (containerWidth - totalGap) / sumAR);
    }
    rows.push({
      height: h,
      items: row.map((r) => ({ item: r.item, width: r.ar * h, height: h })),
    });
  }

  return rows;
}

export function createProGallery({
  supabaseUrl,
  publishableKey,
  photoOriginals = {},
  nyMemoryPhotos = new Set(),
  onDataChange = () => {},
  onRequestUpload = () => {},
  onRequestBackToRing = () => {},
}) {
  const supabase = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const state = {
    isOpen: false,
    isLoading: true,
    folders: [],
    photos: [],
    commentsByPhoto: new Map(), // photoId -> Comment[]
    commentCounts: new Map(),   // photoId -> number
    activeFolderId: 'ALL',
    densityScale: 1,            // 0.78 紧凑 | 1 标准 | 1.32 大图（双指捏合切换）
    lightboxIndex: -1,
    lightboxList: [],
    zoomed: false,
    zoomScale: 1,
    panX: 0,
    panY: 0,
    sheetOpen: false,
    realtimeSubscribed: false,
    realtimeChannel: null,
  };

  let rootEl, folderStripEl, manageFolderBtn, newFolderBtn, gridEl, subTitleEl, subMetaEl, gestureToastEl;
  let lbEl, lbStageEl, lbImgWrapEl, lbImgEl, lbCounterEl, lbOrigLinkEl, lbZoomBtnEl;
  let lbPrevBtn, lbNextBtn, lbTitleEl, lbStoryEl, lbFolderSelectEl, lbEditBtn, lbDeleteBtn;
  let lbCommentsTitleEl, lbCommentListEl, lbNickInput, lbPassInput, lbPassSavedBtn, lbTextInput, lbSendBtn, lbComposerErr;
  let lbMobileTitleEl, lbMobileStoryEl, lbSheetTriggerBtn, lbSheetCloseBtn;
  let dialogBackdrop, dialogBox;
  let resizeObserver = null;
  let relayoutTimer = null;
  let toastTimer = null;
  let popstateHandler = null;
  let ignoreNextPopstate = 0;

  function popNavHistoryIf(expectedView) {
    try {
      if (window.history && window.history.state?.pgView === expectedView) {
        ignoreNextPopstate++;
        window.history.back();
      }
    } catch {}
  }

  function showGestureToast(text) {
    if (!gestureToastEl) return;
    gestureToastEl.textContent = text;
    gestureToastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => gestureToastEl.classList.remove('show'), 1400);
  }

  function pushNavHistory(view) {
    try {
      if (window.history && window.history.pushState) {
        window.history.pushState({ pgView: view, ts: Date.now() }, '');
      }
    } catch {}
  }

  function getSavedPasscode() {
    try { return localStorage.getItem(PASSCODE_STORAGE_KEY) || ''; } catch { return ''; }
  }
  function setSavedPasscode(code) {
    try {
      if (code) localStorage.setItem(PASSCODE_STORAGE_KEY, code);
      else localStorage.removeItem(PASSCODE_STORAGE_KEY);
    } catch {}
  }
  function getSavedNickname() {
    try { return localStorage.getItem(NICKNAME_STORAGE_KEY) || ''; } catch { return ''; }
  }
  function setSavedNickname(nick) {
    try { if (nick) localStorage.setItem(NICKNAME_STORAGE_KEY, nick); } catch {}
  }

  async function callMutation(body) {
    const res = await fetch(`${supabaseUrl}/functions/v1/photo-upload`, {
      method: 'POST',
      headers: {
        apikey: publishableKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) setSavedPasscode('');
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function callDeletePhoto(id, passcode) {
    const res = await fetch(`${supabaseUrl}/functions/v1/photo-upload`, {
      method: 'DELETE',
      headers: {
        apikey: publishableKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id, passcode }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) setSavedPasscode('');
    if (!res.ok) {
      const err = new Error(data.error || `删除失败 (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function resolveOriginalUrl(photo) {
    if (!photo) return '';
    if (photo.source === 'cloud') return photo.public_url;
    const rel = (photo.public_url || '').replace(/^photos\//, '');
    return photoOriginals[rel] || photo.public_url || '';
  }

  function isNYPhoto(photo) {
    if (!photo || photo.source !== 'static') return false;
    const rel = (photo.public_url || '').replace(/^photos\//, '');
    return nyMemoryPhotos.has(rel);
  }

  function getFilteredPhotos() {
    if (state.activeFolderId === 'ALL') return state.photos;
    return state.photos.filter((p) => p.folder_id === state.activeFolderId);
  }

  function sortPhotos() {
    state.photos.sort((a, b) => {
      const oa = a.sort_order ?? 1000;
      const ob = b.sort_order ?? 1000;
      if (oa !== ob) return oa - ob;
      return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    });
  }

  function sortFolders() {
    state.folders.sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100));
  }

  function buildDOM() {
    // 1. 照片墙主容器
    rootEl = document.createElement('div');
    rootEl.id = 'pro-gallery-root';
    rootEl.innerHTML = `
      <div class="pg-top-spacer"></div>
      <div class="pg-toolbar">
        <div class="pg-toolbar-inner">
          <div class="pg-folder-strip" role="tablist" aria-label="相册文件夹"></div>
          <div class="pg-toolbar-actions">
            <button type="button" class="pg-action-btn" data-act="manage-folder" style="display:none;">管理</button>
            <button type="button" class="pg-action-btn" data-act="new-folder">+ 文件夹</button>
          </div>
        </div>
      </div>
      <div class="pg-body">
        <div class="pg-subbar">
          <h2 class="pg-section-title">全部照片</h2>
          <div class="pg-section-meta">0 张</div>
        </div>
        <div class="pg-grid"></div>
      </div>
    `;
    document.body.appendChild(rootEl);

    gestureToastEl = document.createElement('div');
    gestureToastEl.className = 'pg-gesture-toast';
    document.body.appendChild(gestureToastEl);

    folderStripEl = rootEl.querySelector('.pg-folder-strip');
    manageFolderBtn = rootEl.querySelector('[data-act="manage-folder"]');
    newFolderBtn = rootEl.querySelector('[data-act="new-folder"]');
    gridEl = rootEl.querySelector('.pg-grid');
    subTitleEl = rootEl.querySelector('.pg-section-title');
    subMetaEl = rootEl.querySelector('.pg-section-meta');

    newFolderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFolderDialog('create');
    });
    manageFolderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folder = state.folders.find((f) => f.id === state.activeFolderId);
      if (folder) openFolderDialog('manage', folder);
    });

    bindWallGestures();

    // 2. Lightbox 查看器 + 实时评论
    lbEl = document.createElement('div');
    lbEl.id = 'pg-lightbox';
    lbEl.setAttribute('role', 'dialog');
    lbEl.setAttribute('aria-modal', 'true');
    lbEl.innerHTML = `
      <div class="pg-lb-stage">
        <div class="pg-lb-topbar">
          <div class="pg-lb-top-left">
            <button type="button" class="pg-lb-icon-btn" data-lb="back" aria-label="返回照片墙">← 返回</button>
            <div class="pg-lb-counter">1 / 1</div>
          </div>
          <div class="pg-lb-top-actions">
            <a class="pg-lb-icon-btn" data-lb="orig" href="#" target="_blank" rel="noopener">原图</a>
            <button type="button" class="pg-lb-icon-btn" data-lb="zoom" title="缩放">1× / 2×</button>
            <button type="button" class="pg-lb-icon-btn" data-lb="close" aria-label="关闭">×</button>
          </div>
        </div>
        <button type="button" class="pg-lb-nav prev" aria-label="上一张">‹</button>
        <div class="pg-lb-img-wrap">
          <img class="pg-lb-img" src="" alt="" />
        </div>
        <button type="button" class="pg-lb-nav next" aria-label="下一张">›</button>
        <div class="pg-lb-mobile-bar">
          <div class="pg-lb-mobile-meta">
            <div class="pg-lb-mobile-title"></div>
            <div class="pg-lb-mobile-story"></div>
          </div>
          <button type="button" class="pg-lb-sheet-trigger">评论 (0)</button>
        </div>
      </div>

      <aside class="pg-lb-panel">
        <div class="pg-lb-sheet-head">
          <div class="pg-lb-sheet-handle"></div>
          <button type="button" class="pg-lb-sheet-close" aria-label="收起评论">×</button>
        </div>
        <div class="pg-lb-info">
          <div class="pg-lb-title-row">
            <h3 class="pg-lb-title"></h3>
          </div>
          <p class="pg-lb-story"></p>
          <div class="pg-lb-controls">
            <select class="pg-lb-folder-select" aria-label="移动到文件夹"></select>
            <button type="button" class="pg-lb-mini-btn" data-lb="edit">编辑</button>
            <button type="button" class="pg-lb-mini-btn danger" data-lb="delete" style="display:none;">删除照片</button>
          </div>
        </div>
        <div class="pg-lb-comments-head">
          <span class="pg-lb-comments-title">评论 (0)</span>
          <span class="pg-lb-realtime-tag">LIVE SYNC</span>
        </div>
        <div class="pg-lb-comment-list"></div>
        <div class="pg-lb-composer">
          <div class="pg-composer-id-row">
            <input type="text" data-c="nick" maxlength="20" placeholder="你的昵称" />
            <input type="password" data-c="pass" maxlength="32" autocomplete="off" placeholder="暗号" />
            <button type="button" class="pg-passcode-saved-btn" data-c="pass-saved" style="display:none;">已记暗号·改</button>
          </div>
          <div class="pg-composer-input-row">
            <textarea rows="1" data-c="text" maxlength="500" placeholder="写下你的评论…"></textarea>
            <button type="button" class="pg-send-btn">发送</button>
          </div>
          <div class="pg-composer-err"></div>
        </div>
      </aside>
    `;
    document.body.appendChild(lbEl);

    lbStageEl = lbEl.querySelector('.pg-lb-stage');
    lbImgWrapEl = lbEl.querySelector('.pg-lb-img-wrap');
    lbImgEl = lbEl.querySelector('.pg-lb-img');
    lbCounterEl = lbEl.querySelector('.pg-lb-counter');
    lbOrigLinkEl = lbEl.querySelector('[data-lb="orig"]');
    lbZoomBtnEl = lbEl.querySelector('[data-lb="zoom"]');
    lbPrevBtn = lbEl.querySelector('.pg-lb-nav.prev');
    lbNextBtn = lbEl.querySelector('.pg-lb-nav.next');
    lbTitleEl = lbEl.querySelector('.pg-lb-title');
    lbStoryEl = lbEl.querySelector('.pg-lb-story');
    lbFolderSelectEl = lbEl.querySelector('.pg-lb-folder-select');
    lbEditBtn = lbEl.querySelector('[data-lb="edit"]');
    lbDeleteBtn = lbEl.querySelector('[data-lb="delete"]');
    lbCommentsTitleEl = lbEl.querySelector('.pg-lb-comments-title');
    lbCommentListEl = lbEl.querySelector('.pg-lb-comment-list');
    lbNickInput = lbEl.querySelector('[data-c="nick"]');
    lbPassInput = lbEl.querySelector('[data-c="pass"]');
    lbPassSavedBtn = lbEl.querySelector('[data-c="pass-saved"]');
    lbTextInput = lbEl.querySelector('[data-c="text"]');
    lbSendBtn = lbEl.querySelector('.pg-send-btn');
    lbComposerErr = lbEl.querySelector('.pg-composer-err');
    lbMobileTitleEl = lbEl.querySelector('.pg-lb-mobile-title');
    lbMobileStoryEl = lbEl.querySelector('.pg-lb-mobile-story');
    lbSheetTriggerBtn = lbEl.querySelector('.pg-lb-sheet-trigger');
    lbSheetCloseBtn = lbEl.querySelector('.pg-lb-sheet-close');

    // 3. 通用轻量对话框（新建/管理文件夹、编辑照片）
    dialogBackdrop = document.createElement('div');
    dialogBackdrop.id = 'pg-dialog-backdrop';
    dialogBox = document.createElement('div');
    dialogBox.className = 'pg-dialog-box';
    dialogBackdrop.appendChild(dialogBox);
    document.body.appendChild(dialogBackdrop);
    dialogBackdrop.addEventListener('click', (e) => {
      if (e.target === dialogBackdrop) closeDialog();
    });

    bindLightboxEvents();

    // 响应容器尺寸变化，自动重算等高行
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!state.isOpen) return;
        clearTimeout(relayoutTimer);
        relayoutTimer = setTimeout(() => renderGrid(), 70);
      });
      resizeObserver.observe(rootEl);
    }
  }

  function syncComposerPasscodeUI() {
    const saved = getSavedPasscode();
    if (saved) {
      lbPassInput.value = saved;
      lbPassInput.style.display = 'none';
      lbPassSavedBtn.style.display = '';
    } else {
      lbPassInput.style.display = '';
      lbPassSavedBtn.style.display = 'none';
    }
  }

  function switchFolderByDelta(delta) {
    const ids = ['ALL', ...state.folders.map((f) => f.id)];
    const cur = ids.indexOf(state.activeFolderId);
    const next = cur + delta;
    if (next < 0 || next >= ids.length) return;
    state.activeFolderId = ids[next];
    renderFolderBar();
    renderGrid();
    rootEl.scrollTo({ top: 0, behavior: 'smooth' });
    const folder = state.folders.find((f) => f.id === state.activeFolderId);
    showGestureToast(folder ? folder.name : '全部记忆');
    const activeTab = folderStripEl.querySelector('.pg-folder-tab.is-active');
    if (activeTab && activeTab.scrollIntoView) {
      activeTab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  function bindWallGestures() {
    const bodyEl = rootEl.querySelector('.pg-body');
    let sx = 0, sy = 0, tracking = false;
    let pinchStart = 0, pinchHandled = false;

    bodyEl.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        tracking = false;
        pinchStart = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchHandled = false;
        return;
      }
      if (e.touches.length === 1) {
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        tracking = true;
      }
    }, { passive: true });

    bodyEl.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && pinchStart > 0 && !pinchHandled) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const ratio = dist / pinchStart;
        const levels = [0.76, 1, 1.32];
        const labels = ['紧凑视图', '标准视图', '大图视图'];
        const curIdx = levels.indexOf(state.densityScale);
        if (ratio > 1.24 && curIdx < levels.length - 1) {
          pinchHandled = true;
          state.densityScale = levels[curIdx + 1];
          renderGrid();
          showGestureToast(labels[curIdx + 1]);
        } else if (ratio < 0.78 && curIdx > 0) {
          pinchHandled = true;
          state.densityScale = levels[curIdx - 1];
          renderGrid();
          showGestureToast(labels[curIdx - 1]);
        }
      }
    }, { passive: true });

    bodyEl.addEventListener('touchend', (e) => {
      if (e.touches.length < 2) pinchStart = 0;
      if (!tracking || e.changedTouches.length !== 1) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      // 明显的横向滑动（避免误触上下滚动）切换相邻文件夹
      if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.8) {
        switchFolderByDelta(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    // 系统侧滑返回手势（Android / iOS 浏览器历史栈逐级返回）
    popstateHandler = () => {
      if (ignoreNextPopstate > 0) {
        ignoreNextPopstate--;
        return;
      }
      if (dialogBackdrop.classList.contains('open')) {
        closeDialog();
      } else if (state.sheetOpen) {
        setSheetOpen(false, true);
      } else if (lbEl.classList.contains('is-open')) {
        closeLightbox(true);
      } else if (state.isOpen) {
        onRequestBackToRing();
      }
    };
    window.addEventListener('popstate', popstateHandler);
  }

  function applyImageTransform() {
    if (state.zoomScale <= 1.02) {
      lbImgEl.style.transform = '';
      lbImgEl.classList.remove('is-zoomed');
      state.zoomed = false;
      state.zoomScale = 1;
      state.panX = 0;
      state.panY = 0;
      lbZoomBtnEl.textContent = '1× / 2×';
    } else {
      lbImgEl.style.transform = `translate3d(${state.panX.toFixed(1)}px, ${state.panY.toFixed(1)}px, 0) scale(${state.zoomScale.toFixed(3)})`;
      lbImgEl.classList.add('is-zoomed');
      state.zoomed = true;
      lbZoomBtnEl.textContent = '还原';
    }
  }

  function bindLightboxEvents() {
    lbEl.querySelector('[data-lb="close"]').addEventListener('click', () => closeLightbox(false));
    lbEl.querySelector('[data-lb="back"]').addEventListener('click', () => closeLightbox(false));
    lbPrevBtn.addEventListener('click', () => stepLightbox(-1));
    lbNextBtn.addEventListener('click', () => stepLightbox(1));
    lbZoomBtnEl.addEventListener('click', toggleZoom);

    lbSheetTriggerBtn.addEventListener('click', () => setSheetOpen(true));
    lbSheetCloseBtn.addEventListener('click', () => setSheetOpen(false));
    lbEl.querySelector('.pg-lb-mobile-meta').addEventListener('click', () => setSheetOpen(true));

    lbPassSavedBtn.addEventListener('click', () => {
      lbPassSavedBtn.style.display = 'none';
      lbPassInput.style.display = '';
      lbPassInput.focus();
    });

    // 移动照片到另一文件夹
    lbFolderSelectEl.addEventListener('change', async () => {
      const photo = state.lightboxList[state.lightboxIndex];
      if (!photo) return;
      const targetFolderId = lbFolderSelectEl.value;
      if (targetFolderId === photo.folder_id) return;
      const prevFolderId = photo.folder_id;

      const doMove = async (code) => {
        const { photo: updated } = await callMutation({
          action: 'move_photo',
          photo_id: photo.id,
          folder_id: targetFolderId,
          passcode: code,
        });
        setSavedPasscode(code);
        applyPhotoUpdate(updated);
      };

      const saved = getSavedPasscode();
      if (saved) {
        try {
          await doMove(saved);
          return;
        } catch (err) {
          if (err.status !== 401) {
            lbFolderSelectEl.value = prevFolderId || '';
            showComposerError(err.message);
            return;
          }
        }
      }
      openPasscodePrompt('输入暗号以移动照片', async (code) => {
        await doMove(code);
      }, () => {
        lbFolderSelectEl.value = prevFolderId || '';
      });
    });

    // 编辑标题与故事
    lbEditBtn.addEventListener('click', () => {
      const photo = state.lightboxList[state.lightboxIndex];
      if (photo) openEditPhotoDialog(photo);
    });

    // 删除云端照片
    lbDeleteBtn.addEventListener('click', () => {
      const photo = state.lightboxList[state.lightboxIndex];
      if (!photo || photo.source !== 'cloud') return;
      openConfirmPasscodeDialog(
        '删除云端照片',
        '确定从云端共享相册删除这张照片吗？删除后所有人都会同步移除。',
        async (code) => {
          await callDeletePhoto(photo.id, code);
          setSavedPasscode(code);
          removePhotoById(photo.id);
          if (state.lightboxList.length === 0) {
            closeLightbox();
          } else {
            state.lightboxIndex = Math.min(state.lightboxIndex, state.lightboxList.length - 1);
            renderLightboxCurrent();
          }
        }
      );
    });

    // 发送评论
    const submitComment = async () => {
      const photo = state.lightboxList[state.lightboxIndex];
      if (!photo) return;
      const nickname = lbNickInput.value.trim();
      const passcode = lbPassInput.value.trim() || getSavedPasscode();
      const content = lbTextInput.value.trim();

      if (!nickname) { showComposerError('请先填写你的昵称'); lbNickInput.focus(); return; }
      if (!passcode) {
        showComposerError('请填写内部暗号');
        lbPassSavedBtn.style.display = 'none';
        lbPassInput.style.display = '';
        lbPassInput.focus();
        return;
      }
      if (!content) { showComposerError('评论内容不能为空'); lbTextInput.focus(); return; }

      showComposerError('');
      lbSendBtn.disabled = true;
      lbSendBtn.textContent = '发送中';
      try {
        const { comment } = await callMutation({
          action: 'add_comment',
          photo_id: photo.id,
          nickname,
          content,
          passcode,
        });
        setSavedNickname(nickname);
        setSavedPasscode(passcode);
        syncComposerPasscodeUI();
        lbTextInput.value = '';
        addCommentLocal(comment);
        renderCommentsFor(photo.id);
        updateTileBadge(photo.id);
        lbCommentListEl.scrollTop = lbCommentListEl.scrollHeight;
      } catch (err) {
        if (err.status === 401) syncComposerPasscodeUI();
        showComposerError(err.message || '发送失败，请重试');
      } finally {
        lbSendBtn.disabled = false;
        lbSendBtn.textContent = '发送';
      }
    };

    lbSendBtn.addEventListener('click', submitComment);
    lbTextInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitComment();
      }
    });

    // 键盘快捷键
    document.addEventListener('keydown', (e) => {
      if (!lbEl.classList.contains('is-open')) return;
      if (dialogBackdrop.classList.contains('open')) {
        if (e.key === 'Escape') closeDialog();
        return;
      }
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') stepLightbox(-1);
      else if (e.key === 'ArrowRight') stepLightbox(1);
    });

    // 桌面点击/双击 + 移动端单击照片返回 / 双击缩放 / 双指捏合缩放 / 放大后单指拖动 / 左右滑切图 / 下滑关闭 / 上滑拉出评论
    let touchStartX = 0, touchStartY = 0, touchDeltaX = 0, touchDeltaY = 0, touchStartTime = 0;
    let isSwiping = false, isPanning = false, panStartX = 0, panStartY = 0, swipeAxis = null;
    let lastTapTime = 0, singleTapTimer = null, touchMoved = false;
    let pinchStartDist = 0, pinchStartScale = 1;
    let lastTouchEndAt = 0;

    function handleStageSingleTap() {
      if (state.sheetOpen) {
        setSheetOpen(false);
        return;
      }
      if (state.zoomed) {
        state.zoomScale = 1;
        applyImageTransform();
        return;
      }
      closeLightbox(false);
    }

    // 桌面鼠标点击照片/空白处返回，双击缩放
    lbStageEl.addEventListener('click', (e) => {
      if (Date.now() - lastTouchEndAt < 450) return;
      if (e.target.closest('.pg-lb-topbar') || e.target.closest('.pg-lb-mobile-bar') || e.target.closest('.pg-lb-nav')) return;
      clearTimeout(singleTapTimer);
      singleTapTimer = setTimeout(() => {
        handleStageSingleTap();
      }, 220);
    });

    lbImgEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      clearTimeout(singleTapTimer);
      toggleZoom();
    });

    lbStageEl.addEventListener('touchstart', (e) => {
      if (e.target.closest('.pg-lb-topbar') || e.target.closest('.pg-lb-mobile-bar')) return;
      touchMoved = false;
      if (e.touches.length === 2) {
        clearTimeout(singleTapTimer);
        isSwiping = false;
        isPanning = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy);
        pinchStartScale = state.zoomScale;
        return;
      }
      if (e.touches.length !== 1) return;
      const now = Date.now();
      touchStartTime = now;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchDeltaX = 0;
      touchDeltaY = 0;
      swipeAxis = null;

      if (now - lastTapTime < 260) {
        clearTimeout(singleTapTimer);
        lastTapTime = 0;
        isSwiping = false;
        isPanning = false;
        toggleZoom();
        return;
      }
      lastTapTime = now;

      if (state.sheetOpen) return;

      if (state.zoomed) {
        isPanning = true;
        panStartX = state.panX;
        panStartY = state.panY;
        lbImgEl.style.transition = 'none';
      } else {
        isSwiping = true;
        lbImgWrapEl.classList.add('is-dragging');
      }
    }, { passive: true });

    lbStageEl.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        touchMoved = true;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        state.zoomScale = Math.max(1, Math.min(3.2, pinchStartScale * (dist / pinchStartDist)));
        applyImageTransform();
        return;
      }
      if (e.touches.length !== 1) return;
      touchDeltaX = e.touches[0].clientX - touchStartX;
      touchDeltaY = e.touches[0].clientY - touchStartY;
      if (Math.abs(touchDeltaX) > 8 || Math.abs(touchDeltaY) > 8) touchMoved = true;

      if (isPanning && state.zoomed) {
        e.preventDefault();
        const limit = 220 * state.zoomScale;
        state.panX = Math.max(-limit, Math.min(limit, panStartX + touchDeltaX));
        state.panY = Math.max(-limit, Math.min(limit, panStartY + touchDeltaY));
        applyImageTransform();
        return;
      }

      if (!isSwiping || state.zoomed) return;
      if (!swipeAxis && (Math.abs(touchDeltaX) > 8 || Math.abs(touchDeltaY) > 8)) {
        swipeAxis = Math.abs(touchDeltaX) >= Math.abs(touchDeltaY) ? 'x' : 'y';
      }
      if (swipeAxis === 'x') {
        lbImgWrapEl.style.transform = `translate3d(${touchDeltaX * 0.72}px, 0, 0)`;
      } else if (swipeAxis === 'y' && touchDeltaY > 0) {
        const scale = Math.max(0.82, 1 - touchDeltaY / 750);
        const bgAlpha = Math.max(0.35, 1 - touchDeltaY / 420);
        lbEl.style.background = `rgba(5, 5, 7, ${bgAlpha.toFixed(2)})`;
        lbImgWrapEl.style.transform = `translate3d(0, ${touchDeltaY * 0.8}px, 0) scale(${scale.toFixed(3)})`;
      }
    }, { passive: false });

    lbStageEl.addEventListener('touchend', (e) => {
      lastTouchEndAt = Date.now();
      if (e.touches.length < 2) {
        pinchStartDist = 0;
        if (state.zoomScale <= 1.06) {
          state.zoomScale = 1;
          applyImageTransform();
        }
      }
      if (isPanning) {
        isPanning = false;
        lbImgEl.style.transition = '';
      }
      if (isSwiping) {
        isSwiping = false;
        lbImgWrapEl.classList.remove('is-dragging');
        lbImgWrapEl.style.transform = '';
        lbEl.style.background = '';
        const dt = Math.max(1, Date.now() - touchStartTime);
        const quickFlickX = Math.abs(touchDeltaX) > 26 && dt < 220;
        if (swipeAxis === 'x' && (Math.abs(touchDeltaX) > 42 || quickFlickX)) {
          stepLightbox(touchDeltaX < 0 ? 1 : -1);
          return;
        }
        if (swipeAxis === 'y' && touchDeltaY > 70) {
          closeLightbox(false);
          return;
        }
        if (swipeAxis === 'y' && touchDeltaY < -65 && window.innerWidth < 900) {
          setSheetOpen(true);
          return;
        }
      }

      // 单击照片或空白处：延迟 240ms 确认非双击后返回上一级（或收起评论/还原缩放）
      if (!touchMoved && e.touches.length === 0 && lastTapTime !== 0) {
        clearTimeout(singleTapTimer);
        singleTapTimer = setTimeout(() => {
          handleStageSingleTap();
        }, 240);
      }
    }, { passive: true });
  }

  function showComposerError(msg) {
    if (!msg) {
      lbComposerErr.textContent = '';
      lbComposerErr.classList.remove('show');
    } else {
      lbComposerErr.textContent = msg;
      lbComposerErr.classList.add('show');
    }
  }

  function toggleZoom() {
    state.zoomScale = state.zoomed ? 1 : 2.0;
    state.panX = 0;
    state.panY = 0;
    applyImageTransform();
  }

  function setSheetOpen(open, fromPopstate = false) {
    const wasOpen = state.sheetOpen;
    state.sheetOpen = open;
    lbEl.classList.toggle('is-sheet-open', open);
    if (open) {
      syncComposerPasscodeUI();
      if (!wasOpen) pushNavHistory('sheet');
    } else if (wasOpen && !fromPopstate) {
      popNavHistoryIf('sheet');
    }
  }

  function renderFolderBar() {
    if (!folderStripEl) return;
    folderStripEl.innerHTML = '';

    const countByFolder = new Map();
    const coverByFolder = new Map();
    for (const p of state.photos) {
      if (p.folder_id) {
        countByFolder.set(p.folder_id, (countByFolder.get(p.folder_id) || 0) + 1);
        if (!coverByFolder.has(p.folder_id)) coverByFolder.set(p.folder_id, p.public_url);
      }
    }

    // 「全部」标签
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `pg-folder-tab is-all${state.activeFolderId === 'ALL' ? ' is-active' : ''}`;
    allBtn.innerHTML = `<span>全部</span><span class="pg-folder-count">${state.photos.length}</span>`;
    allBtn.addEventListener('click', () => {
      state.activeFolderId = 'ALL';
      renderFolderBar();
      renderGrid();
    });
    folderStripEl.appendChild(allBtn);

    // 各文件夹标签（含封面缩略图与照片计数）
    for (const folder of state.folders) {
      const cnt = countByFolder.get(folder.id) || 0;
      const cover = coverByFolder.get(folder.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pg-folder-tab${state.activeFolderId === folder.id ? ' is-active' : ''}`;
      const thumbHtml = cover
        ? `<span class="pg-folder-thumb"><img src="${escapeHtml(cover)}" loading="lazy" alt="" /></span>`
        : `<span class="pg-folder-thumb"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.5 3.5h4.5l1.5 1.8h7v7.2h-13z"/></svg></span>`;
      btn.innerHTML = `${thumbHtml}<span>${escapeHtml(folder.name)}</span><span class="pg-folder-count">${cnt}</span>`;
      btn.addEventListener('click', () => {
        state.activeFolderId = folder.id;
        renderFolderBar();
        renderGrid();
      });
      folderStripEl.appendChild(btn);
    }

    manageFolderBtn.style.display = state.activeFolderId === 'ALL' ? 'none' : '';
  }

  function renderGrid() {
    if (!gridEl || !rootEl) return;
    const items = getFilteredPhotos();
    const activeFolder = state.folders.find((f) => f.id === state.activeFolderId);
    subTitleEl.textContent = activeFolder ? activeFolder.name : '全部记忆';
    subMetaEl.textContent = `${items.length} 张照片`;

    gridEl.innerHTML = '';

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pg-empty';
      if (state.isLoading) {
        empty.innerHTML = '<div class="pg-empty-title">正在加载相册…</div>';
      } else {
        empty.innerHTML = `
          <div class="pg-empty-title">这个文件夹还没有照片</div>
          <div class="pg-empty-sub">上传新照片，或在查看任意照片时将它移动到这里</div>
          <button type="button" class="pg-action-btn">上传照片到此文件夹</button>
        `;
        empty.querySelector('button').addEventListener('click', () => {
          onRequestUpload(activeFolder ? activeFolder.id : null);
        });
      }
      gridEl.appendChild(empty);
      return;
    }

    const bodyRect = gridEl.getBoundingClientRect();
    const containerW = Math.max(260, Math.floor(bodyRect.width || (window.innerWidth - 24)));
    const isMobile = containerW < 520;
    const gap = isMobile ? 6 : 10;
    const baseTargetH = containerW < 460 ? 168 : (containerW < 760 ? 202 : (containerW < 1100 ? 236 : 268));
    const targetH = Math.round(baseTargetH * state.densityScale);
    const rows = computeJustifiedRows(items, containerW, targetH, gap);

    const frag = document.createDocumentFragment();
    rows.forEach((row) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'pg-row';
      rowEl.style.height = `${Math.round(row.height)}px`;

      row.items.forEach(({ item, width }) => {
        const tile = document.createElement('div');
        tile.className = 'pg-tile';
        tile.dataset.photoId = item.id;
        tile.style.width = `${width.toFixed(2)}px`;
        tile.style.height = `${Math.round(row.height)}px`;

        const img = document.createElement('img');
        img.src = item.public_url;
        img.alt = item.meta || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('load', () => {
          tile.classList.add('is-loaded');
          // 如果云端老数据缺失宽高，加载后自动补正比例并重排
          if ((!item.width || !item.height) && img.naturalWidth && img.naturalHeight) {
            item.width = img.naturalWidth;
            item.height = img.naturalHeight;
            clearTimeout(relayoutTimer);
            relayoutTimer = setTimeout(() => renderGrid(), 120);
          }
        });
        if (img.complete && img.naturalWidth) tile.classList.add('is-loaded');

        const scrim = document.createElement('div');
        scrim.className = 'pg-tile-scrim';

        const footer = document.createElement('div');
        footer.className = 'pg-tile-footer';
        footer.innerHTML = `<span class="pg-tile-caption">${escapeHtml(item.meta)}</span>`;

        const badges = document.createElement('div');
        badges.className = 'pg-tile-badges';
        const cCount = state.commentCounts.get(item.id) || 0;
        if (cCount > 0) {
          badges.innerHTML = `<span class="pg-comment-badge"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 3.5h11v8h-6l-3 2.5v-2.5h-2z"/></svg>${cCount}</span>`;
        }

        tile.appendChild(img);
        if (isNYPhoto(item)) {
          const stamp = document.createElement('div');
          stamp.className = 'pg-ny-stamp';
          stamp.textContent = '2026 元旦';
          tile.appendChild(stamp);
        }
        tile.appendChild(scrim);
        tile.appendChild(badges);
        tile.appendChild(footer);

        tile.addEventListener('click', () => openLightbox(item.id));
        rowEl.appendChild(tile);
      });

      frag.appendChild(rowEl);
    });
    gridEl.appendChild(frag);
  }

  function updateTileBadge(photoId) {
    if (!gridEl) return;
    const tile = gridEl.querySelector(`.pg-tile[data-photo-id="${photoId}"]`);
    if (!tile) return;
    const badges = tile.querySelector('.pg-tile-badges');
    if (!badges) return;
    const cCount = state.commentCounts.get(photoId) || 0;
    badges.innerHTML = cCount > 0
      ? `<span class="pg-comment-badge"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 3.5h11v8h-6l-3 2.5v-2.5h-2z"/></svg>${cCount}</span>`
      : '';
  }

  function openLightbox(photoId) {
    state.lightboxList = getFilteredPhotos();
    const idx = state.lightboxList.findIndex((p) => p.id === photoId);
    if (idx === -1) return;
    state.lightboxIndex = idx;
    state.zoomScale = 1;
    state.panX = 0;
    state.panY = 0;
    setSheetOpen(false);
    applyImageTransform();

    if (!lbNickInput.value) lbNickInput.value = getSavedNickname();
    syncComposerPasscodeUI();
    showComposerError('');

    lbEl.classList.add('is-open');
    requestAnimationFrame(() => lbEl.classList.add('is-visible'));
    pushNavHistory('lightbox');
    renderLightboxCurrent();
  }

  function closeLightbox(fromPopstate = false) {
    if (!lbEl.classList.contains('is-open')) return;
    if (state.sheetOpen) setSheetOpen(false, true);
    state.zoomScale = 1;
    applyImageTransform();
    lbEl.classList.remove('is-visible');
    setTimeout(() => {
      lbEl.classList.remove('is-open');
      state.lightboxIndex = -1;
    }, 220);
    if (!fromPopstate) popNavHistoryIf('lightbox');
  }

  function stepLightbox(delta) {
    if (!state.lightboxList.length) return;
    const next = state.lightboxIndex + delta;
    if (next < 0 || next >= state.lightboxList.length) return;
    state.lightboxIndex = next;
    state.zoomScale = 1;
    state.panX = 0;
    state.panY = 0;
    applyImageTransform();
    renderLightboxCurrent();
  }

  function renderLightboxCurrent() {
    const photo = state.lightboxList[state.lightboxIndex];
    if (!photo) return;

    lbCounterEl.textContent = `${state.lightboxIndex + 1} / ${state.lightboxList.length}`;
    lbPrevBtn.disabled = state.lightboxIndex <= 0;
    lbNextBtn.disabled = state.lightboxIndex >= state.lightboxList.length - 1;

    lbImgEl.style.opacity = '0.35';
    lbImgEl.onload = () => { lbImgEl.style.opacity = '1'; };
    lbImgEl.src = photo.public_url;
    lbImgEl.alt = photo.meta || '';
    if (lbImgEl.complete) lbImgEl.style.opacity = '1';

    const orig = resolveOriginalUrl(photo);
    lbOrigLinkEl.href = orig || '#';
    lbOrigLinkEl.style.display = orig ? '' : 'none';

    lbTitleEl.textContent = photo.meta || '未命名';
    lbStoryEl.textContent = photo.story || '暂无故事记录。';
    lbMobileTitleEl.textContent = photo.meta || '未命名';
    lbMobileStoryEl.textContent = photo.story || '';

    // 填充文件夹切换下拉框
    lbFolderSelectEl.innerHTML = state.folders
      .map((f) => `<option value="${f.id}"${f.id === photo.folder_id ? ' selected' : ''}>📁 ${escapeHtml(f.name)}</option>`)
      .join('');

    lbDeleteBtn.style.display = photo.source === 'cloud' ? '' : 'none';

    renderCommentsFor(photo.id);
    fetchCommentsForPhoto(photo.id);
  }

  async function fetchCommentsForPhoto(photoId) {
    try {
      const { data, error } = await supabase
        .from('comments')
        .select('id, photo_id, nickname, content, created_at')
        .eq('photo_id', photoId)
        .order('created_at', { ascending: true });
      if (error || !data) return;
      state.commentsByPhoto.set(photoId, data);
      state.commentCounts.set(photoId, data.length);
      updateTileBadge(photoId);
      const current = state.lightboxList[state.lightboxIndex];
      if (current && current.id === photoId) renderCommentsFor(photoId);
    } catch (e) {
      console.warn('Fetch comments error:', e);
    }
  }

  function addCommentLocal(comment) {
    if (!comment || !comment.id || !comment.photo_id) return;
    const list = state.commentsByPhoto.get(comment.photo_id) || [];
    if (list.some((c) => c.id === comment.id)) return;
    list.push(comment);
    list.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    state.commentsByPhoto.set(comment.photo_id, list);
    state.commentCounts.set(comment.photo_id, list.length);
  }

  function removeCommentLocal(commentId) {
    for (const [pid, list] of state.commentsByPhoto.entries()) {
      const idx = list.findIndex((c) => c.id === commentId);
      if (idx !== -1) {
        list.splice(idx, 1);
        state.commentCounts.set(pid, list.length);
        updateTileBadge(pid);
        const current = state.lightboxList[state.lightboxIndex];
        if (current && current.id === pid) renderCommentsFor(pid);
        return;
      }
    }
    // 若不在已展开缓存中，重拉一次评论计数
    fetchCommentCounts();
  }

  function renderCommentsFor(photoId) {
    const list = state.commentsByPhoto.get(photoId) || [];
    const count = list.length || state.commentCounts.get(photoId) || 0;
    lbCommentsTitleEl.textContent = `评论 (${count})`;
    lbSheetTriggerBtn.textContent = `评论 (${count})`;

    lbCommentListEl.innerHTML = '';
    if (list.length === 0) {
      lbCommentListEl.innerHTML = '<div class="pg-comment-empty">还没有评论，写下第一句回忆吧</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const c of list) {
      const item = document.createElement('div');
      item.className = 'pg-comment-item';
      const initial = (c.nickname || '?').slice(0, 1).toUpperCase();
      item.innerHTML = `
        <div class="pg-comment-avatar" style="background:${avatarTone(c.nickname || '')}">${escapeHtml(initial)}</div>
        <div class="pg-comment-body">
          <div class="pg-comment-meta">
            <span class="pg-comment-nick">${escapeHtml(c.nickname)}</span>
            <span>
              <span class="pg-comment-time">${escapeHtml(formatRelativeTime(c.created_at))}</span>
              <button type="button" class="pg-comment-del" title="删除评论">删除</button>
            </span>
          </div>
          <div class="pg-comment-text">${escapeHtml(c.content)}</div>
        </div>
      `;
      item.querySelector('.pg-comment-del').addEventListener('click', () => {
        openConfirmPasscodeDialog('删除评论', `确定删除 ${c.nickname} 的这条评论吗？`, async (code) => {
          await callMutation({ action: 'delete_comment', id: c.id, passcode: code });
          setSavedPasscode(code);
          syncComposerPasscodeUI();
          removeCommentLocal(c.id);
        });
      });
      frag.appendChild(item);
    }
    lbCommentListEl.appendChild(frag);
  }

  // ── 轻量对话框（新建/管理文件夹、编辑照片、确认暗号） ──
  function closeDialog() {
    dialogBackdrop.classList.remove('open');
    dialogBox.innerHTML = '';
  }

  function openPasscodePrompt(title, onSubmit, onCancel = () => {}) {
    dialogBox.innerHTML = `
      <h4 class="pg-dialog-title">${escapeHtml(title)}</h4>
      <div class="pg-dialog-field">
        <label>内部暗号</label>
        <input type="password" data-d="pass" maxlength="32" autocomplete="off" placeholder="请输入暗号" value="${escapeHtml(getSavedPasscode())}" />
      </div>
      <div class="pg-dialog-err"></div>
      <div class="pg-dialog-actions">
        <button type="button" data-d="cancel">取消</button>
        <button type="button" class="primary" data-d="ok">确认</button>
      </div>
    `;
    const passEl = dialogBox.querySelector('[data-d="pass"]');
    const errEl = dialogBox.querySelector('.pg-dialog-err');
    const okBtn = dialogBox.querySelector('[data-d="ok"]');
    dialogBox.querySelector('[data-d="cancel"]').addEventListener('click', () => { closeDialog(); onCancel(); });
    okBtn.addEventListener('click', async () => {
      const code = passEl.value.trim();
      if (!code) { errEl.textContent = '请输入暗号'; errEl.classList.add('show'); return; }
      okBtn.disabled = true;
      okBtn.textContent = '处理中…';
      try {
        await onSubmit(code);
        closeDialog();
      } catch (err) {
        errEl.textContent = err.message || '操作失败';
        errEl.classList.add('show');
        okBtn.disabled = false;
        okBtn.textContent = '确认';
      }
    });
    dialogBackdrop.classList.add('open');
    passEl.focus();
  }

  function openConfirmPasscodeDialog(title, desc, onConfirm) {
    const saved = getSavedPasscode();
    dialogBox.innerHTML = `
      <h4 class="pg-dialog-title">${escapeHtml(title)}</h4>
      <p style="margin:0 0 12px;font-size:12.5px;line-height:1.6;color:#aaa;">${escapeHtml(desc)}</p>
      <div class="pg-dialog-field" style="${saved ? 'display:none;' : ''}">
        <label>内部暗号</label>
        <input type="password" data-d="pass" maxlength="32" autocomplete="off" placeholder="请输入暗号" value="${escapeHtml(saved)}" />
      </div>
      <div class="pg-dialog-err"></div>
      <div class="pg-dialog-actions">
        <button type="button" data-d="cancel">取消</button>
        <button type="button" class="danger" data-d="ok">确认删除</button>
      </div>
    `;
    const passWrap = dialogBox.querySelector('.pg-dialog-field');
    const passEl = dialogBox.querySelector('[data-d="pass"]');
    const errEl = dialogBox.querySelector('.pg-dialog-err');
    const okBtn = dialogBox.querySelector('[data-d="ok"]');
    dialogBox.querySelector('[data-d="cancel"]').addEventListener('click', closeDialog);
    okBtn.addEventListener('click', async () => {
      const code = passEl.value.trim();
      if (!code) {
        passWrap.style.display = '';
        errEl.textContent = '请输入暗号';
        errEl.classList.add('show');
        passEl.focus();
        return;
      }
      okBtn.disabled = true;
      okBtn.textContent = '处理中…';
      try {
        await onConfirm(code);
        closeDialog();
      } catch (err) {
        if (err.status === 401) passWrap.style.display = '';
        errEl.textContent = err.message || '操作失败';
        errEl.classList.add('show');
        okBtn.disabled = false;
        okBtn.textContent = '确认删除';
      }
    });
    dialogBackdrop.classList.add('open');
    if (!saved) passEl.focus();
  }

  function openFolderDialog(mode, folder = null) {
    const saved = getSavedPasscode();
    const isCreate = mode === 'create';
    dialogBox.innerHTML = `
      <h4 class="pg-dialog-title">${isCreate ? '新建文件夹' : '管理文件夹'}</h4>
      <div class="pg-dialog-field">
        <label>文件夹名称</label>
        <input type="text" data-d="name" maxlength="30" placeholder="例如：2027 跨年夜" value="${escapeHtml(folder?.name || '')}" />
      </div>
      <div class="pg-dialog-field" style="${saved ? 'display:none;' : ''}">
        <label>内部暗号</label>
        <input type="password" data-d="pass" maxlength="32" autocomplete="off" placeholder="请输入暗号" value="${escapeHtml(saved)}" />
      </div>
      <div class="pg-dialog-err"></div>
      <div class="pg-dialog-actions">
        <button type="button" data-d="cancel">取消</button>
        ${!isCreate && !folder?.is_default ? '<button type="button" class="danger" data-d="del">删除</button>' : ''}
        <button type="button" class="primary" data-d="ok">${isCreate ? '创建' : '保存'}</button>
      </div>
    `;
    const nameEl = dialogBox.querySelector('[data-d="name"]');
    const passWrap = dialogBox.querySelectorAll('.pg-dialog-field')[1];
    const passEl = dialogBox.querySelector('[data-d="pass"]');
    const errEl = dialogBox.querySelector('.pg-dialog-err');
    const okBtn = dialogBox.querySelector('[data-d="ok"]');
    const delBtn = dialogBox.querySelector('[data-d="del"]');

    dialogBox.querySelector('[data-d="cancel"]').addEventListener('click', closeDialog);

    okBtn.addEventListener('click', async () => {
      const name = nameEl.value.trim();
      const code = passEl.value.trim();
      if (!name) { errEl.textContent = '请输入文件夹名称'; errEl.classList.add('show'); nameEl.focus(); return; }
      if (!code) { passWrap.style.display = ''; errEl.textContent = '请输入暗号'; errEl.classList.add('show'); passEl.focus(); return; }
      okBtn.disabled = true;
      okBtn.textContent = '保存中…';
      try {
        if (isCreate) {
          const { folder: created } = await callMutation({ action: 'create_folder', name, passcode: code });
          setSavedPasscode(code);
          upsertFolderLocal(created);
          state.activeFolderId = created.id;
        } else {
          const { folder: updated } = await callMutation({ action: 'rename_folder', id: folder.id, name, passcode: code });
          setSavedPasscode(code);
          upsertFolderLocal(updated);
        }
        renderFolderBar();
        renderGrid();
        notifyChange();
        closeDialog();
      } catch (err) {
        if (err.status === 401) passWrap.style.display = '';
        errEl.textContent = err.message || '操作失败';
        errEl.classList.add('show');
        okBtn.disabled = false;
        okBtn.textContent = isCreate ? '创建' : '保存';
      }
    });

    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        const code = passEl.value.trim();
        if (!code) { passWrap.style.display = ''; errEl.textContent = '请输入暗号以删除文件夹'; errEl.classList.add('show'); passEl.focus(); return; }
        delBtn.disabled = true;
        delBtn.textContent = '删除中…';
        try {
          const res = await callMutation({ action: 'delete_folder', id: folder.id, passcode: code });
          setSavedPasscode(code);
          removeFolderLocal(folder.id, res.fallback_folder_id);
          renderFolderBar();
          renderGrid();
          notifyChange();
          closeDialog();
        } catch (err) {
          if (err.status === 401) passWrap.style.display = '';
          errEl.textContent = err.message || '删除失败';
          errEl.classList.add('show');
          delBtn.disabled = false;
          delBtn.textContent = '删除';
        }
      });
    }

    dialogBackdrop.classList.add('open');
    nameEl.focus();
  }

  function openEditPhotoDialog(photo) {
    const saved = getSavedPasscode();
    dialogBox.innerHTML = `
      <h4 class="pg-dialog-title">编辑照片信息</h4>
      <div class="pg-dialog-field">
        <label>卡片标题</label>
        <input type="text" data-d="meta" maxlength="60" value="${escapeHtml(photo.meta || '')}" />
      </div>
      <div class="pg-dialog-field">
        <label>记忆文案</label>
        <textarea rows="3" data-d="story" maxlength="400">${escapeHtml(photo.story || '')}</textarea>
      </div>
      <div class="pg-dialog-field" style="${saved ? 'display:none;' : ''}">
        <label>内部暗号</label>
        <input type="password" data-d="pass" maxlength="32" autocomplete="off" placeholder="请输入暗号" value="${escapeHtml(saved)}" />
      </div>
      <div class="pg-dialog-err"></div>
      <div class="pg-dialog-actions">
        <button type="button" data-d="cancel">取消</button>
        <button type="button" class="primary" data-d="ok">保存</button>
      </div>
    `;
    const metaEl = dialogBox.querySelector('[data-d="meta"]');
    const storyEl = dialogBox.querySelector('[data-d="story"]');
    const passWrap = dialogBox.querySelectorAll('.pg-dialog-field')[2];
    const passEl = dialogBox.querySelector('[data-d="pass"]');
    const errEl = dialogBox.querySelector('.pg-dialog-err');
    const okBtn = dialogBox.querySelector('[data-d="ok"]');
    dialogBox.querySelector('[data-d="cancel"]').addEventListener('click', closeDialog);
    okBtn.addEventListener('click', async () => {
      const meta = metaEl.value.trim();
      const story = storyEl.value.trim();
      const code = passEl.value.trim();
      if (!meta) { errEl.textContent = '标题不能为空'; errEl.classList.add('show'); return; }
      if (!code) { passWrap.style.display = ''; errEl.textContent = '请输入暗号'; errEl.classList.add('show'); passEl.focus(); return; }
      okBtn.disabled = true;
      okBtn.textContent = '保存中…';
      try {
        const { photo: updated } = await callMutation({
          action: 'update_photo',
          photo_id: photo.id,
          meta,
          story,
          passcode: code,
        });
        setSavedPasscode(code);
        applyPhotoUpdate(updated);
        closeDialog();
      } catch (err) {
        if (err.status === 401) passWrap.style.display = '';
        errEl.textContent = err.message || '保存失败';
        errEl.classList.add('show');
        okBtn.disabled = false;
        okBtn.textContent = '保存';
      }
    });
    dialogBackdrop.classList.add('open');
    metaEl.focus();
  }

  // ── 本地状态同步辅助 ──
  function upsertFolderLocal(folder) {
    if (!folder || !folder.id) return;
    const idx = state.folders.findIndex((f) => f.id === folder.id);
    if (idx === -1) state.folders.push(folder);
    else state.folders[idx] = { ...state.folders[idx], ...folder };
    sortFolders();
  }

  function removeFolderLocal(folderId, fallbackId = null) {
    state.folders = state.folders.filter((f) => f.id !== folderId);
    for (const p of state.photos) {
      if (p.folder_id === folderId) p.folder_id = fallbackId || null;
    }
    if (state.activeFolderId === folderId) state.activeFolderId = 'ALL';
  }

  function applyPhotoUpdate(updated) {
    if (!updated || !updated.id) return;
    const idx = state.photos.findIndex((p) => p.id === updated.id);
    if (idx === -1) state.photos.push(updated);
    else state.photos[idx] = { ...state.photos[idx], ...updated };
    sortPhotos();
    renderFolderBar();
    if (state.isOpen) renderGrid();

    if (lbEl.classList.contains('is-open')) {
      const curPhoto = state.lightboxList[state.lightboxIndex];
      state.lightboxList = getFilteredPhotos();
      if (curPhoto) {
        const newIdx = state.lightboxList.findIndex((p) => p.id === curPhoto.id);
        if (newIdx !== -1) {
          state.lightboxIndex = newIdx;
          renderLightboxCurrent();
        } else {
          // 照片移出当前筛选文件夹后切到“全部”保持连贯查看
          state.activeFolderId = 'ALL';
          state.lightboxList = getFilteredPhotos();
          state.lightboxIndex = Math.max(0, state.lightboxList.findIndex((p) => p.id === updated.id));
          renderFolderBar();
          if (state.isOpen) renderGrid();
          renderLightboxCurrent();
        }
      }
    }
    notifyChange();
  }

  function removePhotoById(photoId) {
    state.photos = state.photos.filter((p) => p.id !== photoId);
    state.lightboxList = state.lightboxList.filter((p) => p.id !== photoId);
    state.commentsByPhoto.delete(photoId);
    state.commentCounts.delete(photoId);
    renderFolderBar();
    if (state.isOpen) renderGrid();
    notifyChange();
  }

  function notifyChange() {
    onDataChange({ folders: [...state.folders], photos: [...state.photos] });
  }

  async function fetchCommentCounts() {
    try {
      const { data } = await supabase.from('comments').select('photo_id');
      if (!data) return;
      const counts = new Map();
      for (const row of data) {
        counts.set(row.photo_id, (counts.get(row.photo_id) || 0) + 1);
      }
      state.commentCounts = counts;
    } catch (e) {
      console.warn('Comment counts load error:', e);
    }
  }

  async function refreshAll() {
    try {
      const [fRes, pRes] = await Promise.all([
        supabase.from('folders').select('id, name, sort_order, is_default, created_at').order('sort_order', { ascending: true }),
        supabase.from('photos').select('id, storage_path, public_url, meta, story, folder_id, width, height, source, sort_order, created_at').order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
      ]);
      if (fRes.data) { state.folders = fRes.data; sortFolders(); }
      if (pRes.data) { state.photos = pRes.data; sortPhotos(); }
      await fetchCommentCounts();
      state.isLoading = false;
      renderFolderBar();
      if (state.isOpen) renderGrid();
      notifyChange();
    } catch (e) {
      state.isLoading = false;
      console.warn('Gallery refresh failed:', e);
      if (state.isOpen) renderGrid();
    }
  }

  function subscribeRealtime() {
    if (state.realtimeSubscribed) return;
    state.realtimeSubscribed = true;
    try {
      state.realtimeChannel = supabase
        .channel('memorize-gallery-live')
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'comments' }, (payload) => {
          const c = payload.new;
          if (!c) return;
          addCommentLocal(c);
          updateTileBadge(c.photo_id);
          const current = state.lightboxList[state.lightboxIndex];
          if (lbEl.classList.contains('is-open') && current && current.id === c.photo_id) {
            renderCommentsFor(c.photo_id);
          }
        })
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'comments' }, (payload) => {
          if (payload.old?.id) removeCommentLocal(payload.old.id);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'photos' }, (payload) => {
          if (payload.eventType === 'DELETE' && payload.old?.id) {
            removePhotoById(payload.old.id);
          } else if (payload.new?.id) {
            applyPhotoUpdate(payload.new);
          }
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'folders' }, (payload) => {
          if (payload.eventType === 'DELETE' && payload.old?.id) {
            removeFolderLocal(payload.old.id);
          } else if (payload.new?.id) {
            upsertFolderLocal(payload.new);
          }
          renderFolderBar();
          if (state.isOpen) renderGrid();
          notifyChange();
        })
        .subscribe();
    } catch (e) {
      console.warn('Realtime subscription fallback:', e);
    }
  }

  buildDOM();
  subscribeRealtime();

  return {
    refreshAll,
    show() {
      const wasOpen = state.isOpen;
      state.isOpen = true;
      rootEl.classList.add('is-open');
      renderFolderBar();
      if (!wasOpen) pushNavHistory('wall');
      requestAnimationFrame(() => {
        rootEl.classList.add('is-visible');
        renderGrid();
      });
    },
    hide() {
      state.isOpen = false;
      closeLightbox(true);
      closeDialog();
      rootEl.classList.remove('is-visible');
      setTimeout(() => {
        if (!state.isOpen) rootEl.classList.remove('is-open');
      }, 280);
    },
    addPhoto(photo) {
      applyPhotoUpdate(photo);
    },
    openLightboxByPhoto({ id = null, url = null } = {}) {
      let target = null;
      if (id) target = state.photos.find((p) => p.id === id);
      if (!target && url) {
        const clean = String(url).replace(/^\.\//, '');
        target = state.photos.find((p) => p.public_url === clean || p.public_url === url);
      }
      if (!target) return false;
      state.lightboxList = [...state.photos];
      const idx = state.lightboxList.findIndex((p) => p.id === target.id);
      if (idx === -1) return false;
      state.lightboxIndex = idx;
      state.zoomScale = 1;
      state.panX = 0;
      state.panY = 0;
      setSheetOpen(false);
      applyImageTransform();
      if (!lbNickInput.value) lbNickInput.value = getSavedNickname();
      syncComposerPasscodeUI();
      showComposerError('');
      lbEl.classList.add('is-open');
      requestAnimationFrame(() => lbEl.classList.add('is-visible'));
      pushNavHistory('lightbox');
      renderLightboxCurrent();
      return true;
    },
    getFolders() {
      return [...state.folders];
    },
    getPhotos() {
      return [...state.photos];
    },
    getActiveFolderId() {
      return state.activeFolderId === 'ALL'
        ? (state.folders.find((f) => f.is_default)?.id || state.folders[0]?.id || '')
        : state.activeFolderId;
    },
    destroy() {
      if (resizeObserver) resizeObserver.disconnect();
      if (popstateHandler) window.removeEventListener('popstate', popstateHandler);
      if (state.realtimeChannel) supabase.removeChannel(state.realtimeChannel);
    },
  };
}
