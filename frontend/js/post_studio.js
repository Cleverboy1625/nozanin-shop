/* Copywriting Post Studio modal for previewing, styling & publishing Telegram channel posts */
async function openPostStudio(productId) {
  let currentStyle = 'sales';
  let previewData = null;

  async function loadStyle(style) {
    currentStyle = style;
    previewData = await api(`/api/products/${productId}/post-preview?style=${encodeURIComponent(style)}`);
    draw();
  }

  function renderHtmlPreview(captionHtml) {
    // Allow only Telegram-safe formatting tags already escaped by backend
    return String(captionHtml || '')
      .replace(/<blockquote>/g, '<div style="border-left:3px solid var(--uzum);padding:6px 10px;margin:6px 0;background:rgba(112,0,255,0.06);border-radius:6px;font-style:italic;">')
      .replace(/<\/blockquote>/g, '</div>')
      .replace(/\n/g, '<br>');
  }

  function draw() {
    const sheet = document.getElementById('sheet');
    if (!sheet || !previewData) return;
    const targetsText = (previewData.targets && previewData.targets.length)
      ? previewData.targets.join(', ')
      : "Ulanmagan (Profil yoki Sozlamalarda kiriting)";
    const styles = [
      { key: 'sales', label: '🔥 Sotuvchan' },
      { key: 'premium', label: '💎 Nafis butik' },
      { key: 'minimal', label: '⚡ Qisqa' },
    ];
    sheet.innerHTML = `
      <button class="close" id="closeSheet">✕</button>
      <h2>📣 Copywriting Post Studiyasi</h2>
      <div class="sub">Uslubni tanlang, matnni ko‘rib chiqing va kanal/guruhga joylang</div>

      <div class="chips" style="padding:0 0 10px;">
        ${styles.map(s => `<button type="button" class="chip ${currentStyle === s.key ? 'active' : ''}" data-post-style="${s.key}">${s.label}</button>`).join('')}
      </div>

      <div style="border:1.5px solid var(--market-line);border-radius:16px;overflow:hidden;background:#fff;margin-bottom:12px;">
        ${previewData.image_url ? `<img src="${escapeHtml(previewData.image_url)}" alt="" style="width:100%;max-height:190px;object-fit:cover;display:block;">` : ''}
        <div id="postLivePreview" style="padding:12px 14px;font-size:13px;line-height:1.5;color:var(--ink);">
          ${renderHtmlPreview(previewData.caption)}
        </div>
        <div style="padding:0 12px 12px;">
          <div style="background:rgba(112,0,255,0.1);color:var(--uzum);font-weight:700;font-size:12.5px;text-align:center;padding:9px;border-radius:10px;">🛍 Buyurtma berish</div>
        </div>
      </div>

      <div class="field-label">Matnni tahrirlash (Telegram HTML)</div>
      <textarea id="postCaptionEditor" rows="6" style="font-size:12px;line-height:1.45;">${escapeHtml(previewData.caption)}</textarea>

      <div class="field-label">Kanal / guruh manzili</div>
      <input type="text" id="postTargetOverride" value="" placeholder="Sukut bo‘yicha: ${escapeHtml(targetsText)}">
      <div style="font-size:11px;color:var(--muted);margin-top:4px;">Ulangan manzillar: <b>${escapeHtml(targetsText)}</b></div>

      <div style="display:flex;gap:8px;margin-top:12px;">
        <button type="button" class="btn-secondary" id="copyPostBtn" style="flex:1;margin:0;">📋 Nusxalash</button>
        <button type="button" class="btn-primary" id="publishPostNowBtn" style="flex:2;margin:0;">📣 Kanalga joylash</button>
      </div>
    `;

    document.getElementById('closeSheet').onclick = closeSheet;

    document.querySelectorAll('[data-post-style]').forEach(btn => {
      btn.onclick = async () => {
        try {
          await loadStyle(btn.dataset.postStyle);
        } catch (e) {
          showToast(e.message);
        }
      };
    });

    const editor = document.getElementById('postCaptionEditor');
    const previewEl = document.getElementById('postLivePreview');
    if (editor && previewEl) {
      editor.oninput = () => {
        previewEl.innerHTML = renderHtmlPreview(editor.value);
      };
    }

    const copyBtn = document.getElementById('copyPostBtn');
    if (copyBtn) {
      copyBtn.onclick = () => {
        const plain = (editor ? editor.value : previewData.caption).replace(/<[^>]+>/g, '');
        navigator.clipboard?.writeText(plain).then(() => showToast('Post matni nusxalandi ✓')).catch(() => showToast('Nusxalab bo‘lmadi'));
      };
    }

    const pubBtn = document.getElementById('publishPostNowBtn');
    if (pubBtn) {
      pubBtn.onclick = async () => {
        pubBtn.disabled = true;
        try {
          const override = (document.getElementById('postTargetOverride')?.value || '').trim();
          const body = {
            style: currentStyle,
            caption: editor ? editor.value.trim() : previewData.caption,
          };
          if (override) body.channel_id = override;
          const res = await api(`/api/products/${productId}/publish`, {
            method: 'POST',
            body: JSON.stringify(body),
          });
          if (res.sent_count > 0) {
            showToast(`📣 ${res.sent_count} ta kanal/guruhga joylandi ✓`);
            closeSheet();
          } else {
            showToast((res.errors && res.errors[0]) || 'Kanal ulanmagan (Profil yoki Sozlamalarda kiriting)');
          }
        } catch (e) {
          showToast(e.message);
        } finally {
          pubBtn.disabled = false;
        }
      };
    }
  }

  try {
    await loadStyle('sales');
    document.getElementById('overlay').classList.add('show');
    if (typeof updateBackButtons === 'function') updateBackButtons();
  } catch (e) {
    showToast(e.message);
  }
}
