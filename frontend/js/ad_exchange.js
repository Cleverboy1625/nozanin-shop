/* Admin Cross-Seller Ad Exchange Studio
 * - Create/edit/delete ads for each seller (with product quick-fill & image upload)
 * - Toggle per-seller ad exchange opt-in consent & select participating sellers via checkboxes
 * - Live dry-run match preview guaranteeing a seller NEVER receives their own ad
 * - Launch cross-promo among consenting/checked sellers OR global all-sellers broadcast at any time
 */

let adExchangeData = { ads: [], sellers: [], logs: [] };
let adSelectedSellerIds = new Set();
let adSelectedAdId = ''; // '' = auto round-robin exchange across all active ads
let adLivePlan = null;
let adDispatchBusy = false;

async function loadAdExchange(preserveSelection = false) {
  const box = document.getElementById('sellerBody');
  if (!box || sellerTab !== 'reklama') return;
  if (!adExchangeData.sellers.length && !preserveSelection) {
    box.innerHTML = `<div class="loading-wrap">Reklama almashish yuklanmoqda...</div>`;
  }
  try {
    const data = await api('/api/ads');
    adExchangeData = {
      ads: Array.isArray(data.ads) ? data.ads : [],
      sellers: Array.isArray(data.sellers) ? data.sellers : [],
      logs: Array.isArray(data.logs) ? data.logs : [],
    };
    if (!preserveSelection) {
      adSelectedSellerIds = new Set(
        adExchangeData.sellers
          .filter(s => s.ad_exchange_opt_in && !s.is_frozen && (s.channels || []).length > 0)
          .map(s => s.id)
      );
    } else {
      const validIds = new Set(adExchangeData.sellers.map(s => s.id));
      adSelectedSellerIds = new Set([...adSelectedSellerIds].filter(id => validIds.has(id)));
    }
    if (adSelectedAdId && !adExchangeData.ads.some(a => a.id === adSelectedAdId)) {
      adSelectedAdId = '';
    }
    renderAdExchange();
    refreshAdExchangePlan();
  } catch (e) {
    box.innerHTML = `<div class="studio-card"><div class="empty-state"><div class="big">⚠️</div>Yuklashda xatolik<br><small>${escapeHtml(e.message)}</small></div></div>`;
  }
}

async function refreshAdExchangePlan() {
  const previewEl = document.getElementById('adPlanPreview');
  if (!previewEl) return;
  const checkedIds = [...adSelectedSellerIds];
  if (checkedIds.length === 0) {
    adLivePlan = { deliveries: [], skipped: [] };
    previewEl.innerHTML = `<div class="ad-plan-empty">Belgilangan sotuvchilar yo‘q. Yuqoridan kamida 2 ta rozilik bergan sotuvchini belgilang yoki «Barchasi o‘rtasida» tugmasidan foydalaning.</div>`;
    return;
  }
  previewEl.innerHTML = `<div class="ad-plan-empty">Mos juftliklar hisoblanmoqda...</div>`;
  try {
    const plan = await api('/api/ads/exchange/plan', {
      method: 'POST',
      body: JSON.stringify({
        mode: 'selected',
        ad_id: adSelectedAdId || null,
        target_seller_ids: checkedIds,
        source_seller_ids: adSelectedAdId ? undefined : checkedIds,
      }),
    });
    adLivePlan = plan;
    if (!plan.deliveries || !plan.deliveries.length) {
      const reasons = (plan.skipped || []).slice(0, 3).map(s => `• ${escapeHtml(s.seller_name)}: ${escapeHtml(s.reason)}`).join('<br>');
      previewEl.innerHTML = `
        <div class="ad-plan-empty">
          <b>Mos juftlik topilmadi.</b><br>
          <span style="font-size:12px;">Har bir kanalga faqat <b>boshqa sotuvchining</b> faol reklamasi yuboriladi (o‘z reklamasi yuborilmaydi).</span>
          ${reasons ? `<div style="margin-top:6px;text-align:left;font-size:11.5px;color:var(--muted);">${reasons}</div>` : ''}
        </div>`;
      return;
    }
    previewEl.innerHTML = `
      <div class="ad-plan-head">
        <span>📋 Reja: <b>${plan.deliveries.length} ta</b> kanal/guruhga boshqa sotuvchi reklamasi boradi</span>
      </div>
      <div class="ad-plan-list">
        ${plan.deliveries.map(d => `
          <div class="ad-plan-item">
            <div class="ad-plan-from">
              <span class="ad-tag-src">${escapeHtml(d.source_seller_name)}</span>
              <span class="ad-plan-title">${escapeHtml(d.ad_title)}</span>
            </div>
            <div class="ad-plan-arrow">→</div>
            <div class="ad-plan-to">
              <b>${escapeHtml(d.target_seller_name)}</b>
              <small>${escapeHtml(d.target_chat_id)}</small>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  } catch (e) {
    previewEl.innerHTML = `<div class="ad-plan-empty">Xatolik: ${escapeHtml(e.message)}</div>`;
  }
}

function renderAdExchange() {
  const box = document.getElementById('sellerBody');
  if (!box || sellerTab !== 'reklama') return;
  const { ads, sellers, logs } = adExchangeData;

  const optInCount = sellers.filter(s => s.ad_exchange_opt_in && !s.is_frozen).length;
  const withChannelCount = sellers.filter(s => !s.is_frozen && (s.channels || []).length > 0).length;
  const activeAdsCount = ads.filter(a => a.is_active).length;
  const totalSentCount = ads.reduce((sum, a) => sum + Number(a.sent_count || 0), 0);

  box.innerHTML = `
    <div class="seller-kpis">
      <div class="seller-kpi accent">
        <div class="label">Rozi sotuvchilar</div>
        <div class="value">${optInCount} / ${sellers.length}</div>
        <div class="sub">${withChannelCount} tasida kanal ulangan</div>
      </div>
      <div class="seller-kpi">
        <div class="label">Faol reklamalar</div>
        <div class="value">${activeAdsCount} ta</div>
        <div class="sub">Jami yuborilgan: ${totalSentCount} marta</div>
      </div>
    </div>

    <div class="studio-card">
      <div class="studio-card-head">
        <div>
          <div class="studio-card-title">🤝 Sotuvchilar roziligi va belgilash</div>
          <div class="studio-card-sub">Qarshi sotuvchilar roziliksiz qatnashmaydi — rozilarni belgilab boshqaring</div>
        </div>
      </div>

      <div class="ad-bulk-row">
        <button type="button" class="ad-pill-btn" id="adSelectOptInBtn">✓ Faqat rozilar (${optInCount})</button>
        <button type="button" class="ad-pill-btn" id="adSelectAllBtn">☑ Barcha kanallilar (${withChannelCount})</button>
        <button type="button" class="ad-pill-btn ghost" id="adSelectNoneBtn">☐ Tozalash</button>
      </div>

      ${sellers.length ? `
        <div class="ad-seller-list">
          ${sellers.map(s => {
            const hasChan = (s.channels || []).length > 0;
            const checked = adSelectedSellerIds.has(s.id);
            const disabledCheck = s.is_frozen || !hasChan;
            return `
              <div class="ad-seller-row ${checked ? 'selected' : ''} ${s.is_frozen ? 'frozen' : ''}">
                <label class="ad-check-wrap">
                  <input type="checkbox" class="ad-seller-chk" data-ad-chk="${s.id}" ${checked ? 'checked' : ''} ${disabledCheck ? 'disabled' : ''}>
                  <span class="ad-chk-box"></span>
                </label>
                <div class="ad-seller-info">
                  <div class="ad-seller-name">
                    <b>${escapeHtml(s.full_name)}</b>
                    ${s.is_frozen ? `<span class="ad-mini-pill danger">❄️ Muzlatilgan</span>` : ''}
                    <span class="ad-mini-pill ${s.ad_exchange_opt_in ? 'ok' : 'muted'}">${s.ad_exchange_opt_in ? '✓ Rozi' : '✕ Qarshi'}</span>
                  </div>
                  <div class="ad-seller-meta">
                    ${hasChan
                      ? `<span class="ad-chan-tag">📢 ${escapeHtml(s.channels.join(', '))}</span>`
                      : `<span class="ad-chan-missing">⚠️ Kanal ulanmagan</span>`}
                    <span>· ${s.active_ads_count} faol reklama</span>
                  </div>
                </div>
                <div class="ad-seller-ctrls">
                  <button type="button" class="ad-icon-btn" data-ad-chan="${s.id}" title="Kanal/guruh ulash">📢</button>
                  <label class="switch" title="Reklama almashishga rozilik">
                    <input type="checkbox" data-ad-consent="${s.id}" ${s.ad_exchange_opt_in ? 'checked' : ''}>
                    <span class="slider"></span>
                  </label>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : `<div class="empty-state" style="padding:18px;">Hozircha sotuvchilar yo‘q</div>`}
    </div>

    <div class="studio-card ad-launcher-card">
      <div class="studio-card-head">
        <div>
          <div class="studio-card-title">🔁 Reklama almashish boshqaruvi</div>
          <div class="studio-card-sub">Har bir kanalga o‘z reklamasi emas, boshqa sotuvchining reklamasi ketadi</div>
        </div>
      </div>

      <div class="uz-field" style="margin-bottom:10px;">
        <label>Qaysi reklama yuborilsin?</label>
        <select id="adExchangeSelect">
          <option value="" ${!adSelectedAdId ? 'selected' : ''}>🔄 Avto-almashish (har bir kanalga boshqa sotuvchi reklamasi)</option>
          ${ads.filter(a => a.is_active).map(a => `
            <option value="${a.id}" ${adSelectedAdId === a.id ? 'selected' : ''}>
              📣 ${escapeHtml(a.seller_name)} — ${escapeHtml(a.title)}
            </option>
          `).join('')}
        </select>
      </div>

      <div id="adPlanPreview" class="ad-plan-box">
        <div class="ad-plan-empty">Reja yuklanmoqda...</div>
      </div>

      <div class="ad-action-stack">
        <button type="button" class="btn-primary" id="runSelectedExchangeBtn" ${adDispatchBusy ? 'disabled' : ''}>
          🔁 Belgilangan sotuvchilar o‘rtasida reklama almashish (${adSelectedSellerIds.size} ta)
        </button>
        <button type="button" class="ad-global-btn" id="runAllExchangeBtn" ${adDispatchBusy ? 'disabled' : ''}>
          📣 Barchasi o‘rtasida reklama qilish (Admin huquqi · ${withChannelCount} kanal)
        </button>
      </div>
    </div>

    <div class="studio-card">
      <div class="studio-card-head">
        <div>
          <div class="studio-card-title">🎨 Sotuvchilar reklamalari (${ads.length})</div>
          <div class="studio-card-sub">Har bir sotuvchi uchun alohida reklama posti yarating</div>
        </div>
        <button type="button" class="ad-create-btn" id="openNewAdBtn">+ Reklama</button>
      </div>

      ${ads.length ? `
        <div class="ad-cards-list">
          ${ads.map(a => `
            <div class="ad-card-item ${a.is_active ? '' : 'inactive'}">
              <div class="ad-card-top">
                ${a.image_url
                  ? `<img class="ad-img-thumb" src="${escapeHtml(a.image_url)}" alt="">`
                  : `<div class="ad-img-thumb placeholder">📣</div>`}
                <div class="ad-card-body">
                  <div class="ad-card-badges">
                    <span class="ad-tag-src">${escapeHtml(a.seller_name)}</span>
                    <span class="ad-mini-pill ${a.is_active ? 'ok' : 'muted'}">${a.is_active ? 'Faol' : 'O‘chiq'}</span>
                  </div>
                  <div class="ad-card-title">${escapeHtml(a.title)}</div>
                  <div class="ad-card-text">${escapeHtml(a.body_text)}</div>
                  <div class="ad-card-stats">
                    <span>Tugma: <b>${escapeHtml(a.cta_text)}</b></span>
                    <span>· Yuborildi: <b>${a.sent_count || 0}</b> marta</span>
                  </div>
                </div>
              </div>
              <div class="ad-card-actions">
                <button type="button" class="ad-pill-btn primary-soft" data-ad-pick="${a.id}">🔁 Boshqalarga yuborish</button>
                <button type="button" class="ad-pill-btn" data-ad-edit="${a.id}">✏️ Tahrir</button>
                <button type="button" class="ad-pill-btn" data-ad-toggle="${a.id}">${a.is_active ? '⏸ O‘chirish' : '▶ Yoqish'}</button>
                <button type="button" class="ad-pill-btn danger-soft" data-ad-del="${a.id}">🗑</button>
              </div>
            </div>
          `).join('')}
        </div>
      ` : `
        <div class="empty-state" style="padding:20px;">
          <div class="big">📣</div>
          Hozircha sotuvchi reklamalari yaratilmagan.<br>
          <button type="button" class="btn-primary" id="emptyNewAdBtn" style="margin-top:12px;width:auto;padding:10px 18px;">+ Birinchi reklamani yaratish</button>
        </div>
      `}
    </div>

    ${logs.length ? `
      <div class="studio-card">
        <div class="studio-card-head">
          <div>
            <div class="studio-card-title">🕒 Almashuvlar tarixi</div>
            <div class="studio-card-sub">Oxirgi ${logs.length} ta reklama yuborish natijasi</div>
          </div>
        </div>
        <div class="ad-log-list">
          ${logs.slice(0, 15).map(l => `
            <div class="ad-log-row">
              <div style="min-width:0;flex:1;">
                <div class="ad-log-route">
                  <b>${escapeHtml(l.source_seller_name || 'Sotuvchi')}</b> → <b>${escapeHtml(l.target_seller_name || 'Kanal')}</b>
                  <span class="ad-chan-tag">${escapeHtml(l.target_chat_id)}</span>
                </div>
                <div class="ad-log-sub">
                  ${escapeHtml(l.ad_title)} · ${l.mode === 'all' ? 'Barchasi' : 'Rozilar/Tanlangan'}
                  ${l.error_message ? `<span style="color:var(--danger);"> · ${escapeHtml(l.error_message)}</span>` : ''}
                </div>
              </div>
              <span class="ad-mini-pill ${l.status === 'sent' ? 'ok' : 'danger'}">${l.status === 'sent' ? '✓ Yuborildi' : '✕ Xato'}</span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}
  `;

  bindAdExchangeEvents();
}

function bindAdExchangeEvents() {
  const { ads, sellers } = adExchangeData;

  const selOptIn = document.getElementById('adSelectOptInBtn');
  if (selOptIn) selOptIn.onclick = () => {
    adSelectedSellerIds = new Set(sellers.filter(s => s.ad_exchange_opt_in && !s.is_frozen && (s.channels || []).length > 0).map(s => s.id));
    renderAdExchange();
    refreshAdExchangePlan();
  };

  const selAll = document.getElementById('adSelectAllBtn');
  if (selAll) selAll.onclick = () => {
    adSelectedSellerIds = new Set(sellers.filter(s => !s.is_frozen && (s.channels || []).length > 0).map(s => s.id));
    renderAdExchange();
    refreshAdExchangePlan();
  };

  const selNone = document.getElementById('adSelectNoneBtn');
  if (selNone) selNone.onclick = () => {
    adSelectedSellerIds = new Set();
    renderAdExchange();
    refreshAdExchangePlan();
  };

  document.querySelectorAll('[data-ad-chk]').forEach(chk => {
    chk.onchange = () => {
      const sid = chk.dataset.adChk;
      if (chk.checked) adSelectedSellerIds.add(sid);
      else adSelectedSellerIds.delete(sid);
      const btn = document.getElementById('runSelectedExchangeBtn');
      if (btn) btn.textContent = `🔁 Belgilangan sotuvchilar o‘rtasida reklama almashish (${adSelectedSellerIds.size} ta)`;
      chk.closest('.ad-seller-row')?.classList.toggle('selected', chk.checked);
      refreshAdExchangePlan();
    };
  });

  document.querySelectorAll('[data-ad-consent]').forEach(sw => {
    sw.onchange = async () => {
      const sid = sw.dataset.adConsent;
      const optIn = sw.checked;
      try {
        await api(`/api/ads/sellers/${sid}/consent`, {
          method: 'PATCH',
          body: JSON.stringify({ ad_exchange_opt_in: optIn }),
        });
        const seller = sellers.find(x => x.id === sid);
        if (seller) {
          seller.ad_exchange_opt_in = optIn;
          if (optIn && !seller.is_frozen && (seller.channels || []).length > 0) {
            adSelectedSellerIds.add(sid);
          } else if (!optIn) {
            adSelectedSellerIds.delete(sid);
          }
        }
        showToast(optIn ? 'Rozilik yoqildi ✓' : 'Rozilik o‘chirildi');
        renderAdExchange();
        refreshAdExchangePlan();
      } catch (e) {
        sw.checked = !optIn;
        showToast(e.message);
      }
    };
  });

  document.querySelectorAll('[data-ad-chan]').forEach(btn => {
    btn.onclick = async () => {
      const sid = btn.dataset.adChan;
      const seller = sellers.find(x => x.id === sid);
      if (!seller) return;
      const next = prompt(
        `${seller.full_name} uchun Telegram kanal/guruh username yoki ID kiriting\n(Masalan: @sotuvchi_kanali yoki -1001234567890):`,
        seller.channel_id || ''
      );
      if (next === null) return;
      try {
        await api(`/api/ads/sellers/${sid}/consent`, {
          method: 'PATCH',
          body: JSON.stringify({ channel_id: next.trim() }),
        });
        showToast('Kanal/guruh saqlandi ✓');
        await loadAdExchange(true);
      } catch (e) {
        showToast(e.message);
      }
    };
  });

  const selAd = document.getElementById('adExchangeSelect');
  if (selAd) {
    selAd.onchange = () => {
      adSelectedAdId = selAd.value;
      refreshAdExchangePlan();
    };
  }

  const runSelectedBtn = document.getElementById('runSelectedExchangeBtn');
  if (runSelectedBtn) {
    runSelectedBtn.onclick = async () => {
      const ids = [...adSelectedSellerIds];
      if (!ids.length) {
        showToast('Avval kamida 2 ta sotuvchini belgilang');
        return;
      }
      if (!confirm(`Belgilangan ${ids.length} ta sotuvchi kanallariga boshqa sotuvchilarning reklamalarini yuborasizmi?`)) return;
      await executeAdExchange({
        mode: 'selected',
        ad_id: adSelectedAdId || null,
        target_seller_ids: ids,
        source_seller_ids: adSelectedAdId ? undefined : ids,
      });
    };
  }

  const runAllBtn = document.getElementById('runAllExchangeBtn');
  if (runAllBtn) {
    runAllBtn.onclick = async () => {
      const chCount = sellers.filter(s => !s.is_frozen && (s.channels || []).length > 0).length;
      if (chCount < 2 && !adSelectedAdId) {
        showToast('Barchasi o‘rtasida almashish uchun kamida 2 ta kanalli sotuvchi kerak');
        return;
      }
      const msg = adSelectedAdId
        ? `Tanlangan reklamani BARCHA boshqa sotuvchilarning kanallariga yuborishni tasdiqlaysizmi?`
        : `BARCHA kanalli sotuvchilar (${chCount} ta) o‘rtasida reklama almashishni boshlaysizmi?\n(Hech bir sotuvchiga o‘zining reklamasi yuborilmaydi.)`;
      if (!confirm(msg)) return;
      await executeAdExchange({
        mode: 'all',
        ad_id: adSelectedAdId || null,
      });
    };
  }

  const openNew = document.getElementById('openNewAdBtn');
  if (openNew) openNew.onclick = () => openAdEditor(null);
  const emptyNew = document.getElementById('emptyNewAdBtn');
  if (emptyNew) emptyNew.onclick = () => openAdEditor(null);

  document.querySelectorAll('[data-ad-pick]').forEach(btn => {
    btn.onclick = () => {
      adSelectedAdId = btn.dataset.adPick;
      renderAdExchange();
      refreshAdExchangePlan();
      document.getElementById('adExchangeSelect')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast('Reklama tanlandi — pastdagi rejani tekshiring');
    };
  });

  document.querySelectorAll('[data-ad-edit]').forEach(btn => {
    btn.onclick = () => openAdEditor(btn.dataset.adEdit);
  });

  document.querySelectorAll('[data-ad-toggle]').forEach(btn => {
    btn.onclick = async () => {
      const ad = ads.find(x => x.id === btn.dataset.adToggle);
      if (!ad) return;
      try {
        await api(`/api/ads/${ad.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_active: !ad.is_active }),
        });
        showToast(ad.is_active ? 'Reklama to‘xtatildi' : 'Reklama faollashtirildi ✓');
        await loadAdExchange(true);
      } catch (e) {
        showToast(e.message);
      }
    };
  });

  document.querySelectorAll('[data-ad-del]').forEach(btn => {
    btn.onclick = async () => {
      if (!confirm('Bu reklamani o‘chirasizmi?')) return;
      try {
        await api(`/api/ads/${btn.dataset.adDel}`, { method: 'DELETE' });
        showToast('Reklama o‘chirildi');
        await loadAdExchange(true);
      } catch (e) {
        showToast(e.message);
      }
    };
  });
}

async function executeAdExchange(payload) {
  if (adDispatchBusy) return;
  adDispatchBusy = true;
  renderAdExchange();
  try {
    const res = await api('/api/ads/exchange/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const summary = `✓ ${res.sent} ta kanalga yuborildi${res.failed ? `, ${res.failed} ta xato` : ''}`;
    showToast(summary);
    await loadAdExchange(true);
  } catch (e) {
    showToast(e.message || 'Reklama yuborishda xatolik');
  } finally {
    adDispatchBusy = false;
    renderAdExchange();
    refreshAdExchangePlan();
  }
}

function openAdEditor(adId) {
  const { ads, sellers } = adExchangeData;
  const existing = adId ? ads.find(a => a.id === adId) : null;
  const defaultSellerId = existing?.seller_id || (sellers[0]?.id || '');

  const sheet = document.getElementById('sheet');
  if (!sheet) return;

  sheet.innerHTML = `
    <button class="close" id="closeSheet">✕</button>
    <h2>${existing ? '✏️ Reklamani tahrirlash' : '📣 Sotuvchi uchun yangi reklama'}</h2>
    <div class="sub">Bu reklama almashish vaqtida boshqa sotuvchilarning kanal va guruhlariga yuboriladi</div>

    <div class="uz-form-group" style="margin-top:10px;">
      <div class="uz-field">
        <label>Qaysi sotuvchi reklamasi?</label>
        <select id="adFormSeller">
          ${sellers.map(s => `<option value="${s.id}" ${s.id === defaultSellerId ? 'selected' : ''}>${escapeHtml(s.full_name)} ${s.channel_id ? '(' + escapeHtml(s.channel_id) + ')' : ''}</option>`).join('')}
        </select>
      </div>

      <div class="uz-field">
        <label>Mahsulotdan tez to‘ldirish (ixtiyoriy)</label>
        <select id="adFormProductFill">
          <option value="">— O‘zim qo‘lda yozaman —</option>
          ${(products || []).map(p => `<option value="${p.id}">${escapeHtml(p.name)} (${p.variants?.[0] ? money(p.variants[0].price) : ''})</option>`).join('')}
        </select>
      </div>

      <div class="uz-field">
        <label>Reklama sarlavhasi</label>
        <input type="text" id="adFormTitle" value="${escapeHtml(existing?.title || '')}" placeholder="Masalan: Bahorgi kolleksiyaga -35% chegirma!">
      </div>

      <div class="uz-field">
        <label>Reklama matni</label>
        <textarea id="adFormBody" rows="4" placeholder="Sifatli mahsulotlar, 1 kunda yetkazish va olganda naqd to‘lov...">${escapeHtml(existing?.body_text || '')}</textarea>
      </div>

      <div class="uz-field">
        <label>Reklama rasmi (URL yoki fayl yuklang)</label>
        <div style="display:flex;gap:8px;align-items:center;">
          <input type="text" id="adFormImage" value="${escapeHtml(existing?.image_url || '')}" placeholder="/product-images/... yoki https://..." style="flex:1;">
          <label class="ad-pill-btn" style="cursor:pointer;white-space:nowrap;">
            📷 Yuklash
            <input type="file" id="adFormFile" accept="image/*" style="display:none;">
          </label>
        </div>
        <div id="adImgPreviewWrap" style="margin-top:8px;${existing?.image_url ? '' : 'display:none;'}">
          <img id="adImgPreview" src="${escapeHtml(existing?.image_url || '')}" alt="" style="width:100%;max-height:160px;object-fit:cover;border-radius:12px;">
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div class="uz-field">
          <label>Tugma matni</label>
          <input type="text" id="adFormCtaText" value="${escapeHtml(existing?.cta_text || '🛍 Do‘konni ko‘rish')}">
        </div>
        <div class="uz-field">
          <label>Tugma havolasi (ixtiyoriy)</label>
          <input type="text" id="adFormCtaUrl" value="${escapeHtml(existing?.cta_url || '')}" placeholder="https://t.me/Tez_ShopBot">
        </div>
      </div>

      <div class="uz-switch-row">
        <div>
          <b>Reklama faol</b>
          <small>O‘chirilsa avto-almashishda qatnashmaydi</small>
        </div>
        <label class="switch">
          <input type="checkbox" id="adFormActive" ${existing ? (existing.is_active ? 'checked' : '') : 'checked'}>
          <span class="slider"></span>
        </label>
      </div>
    </div>

    <button type="button" class="btn-primary" id="saveAdBtn" style="margin-top:14px;">
      ${existing ? '✓ O‘zgarishlarni saqlash' : '✓ Reklamani yaratish'}
    </button>
  `;

  openModal();
  const closeBtn = document.getElementById('closeSheet');
  if (closeBtn) closeBtn.onclick = closeModal;

  const prodFill = document.getElementById('adFormProductFill');
  if (prodFill) {
    prodFill.onchange = () => {
      const p = (products || []).find(x => x.id === prodFill.value);
      if (!p) return;
      const minP = p.variants?.length ? Math.min(...p.variants.map(v => v.price)) : 0;
      document.getElementById('adFormTitle').value = `${p.name} — Maxsus taklif!`;
      document.getElementById('adFormBody').value =
        `${p.description ? p.description + '\n\n' : ''}💰 Narxi: ${money(minP)}\n🚚 1 kunda tezkor yetkazib berish\n💵 Olganda tekshirib naqd to‘lov!`;
      if (p.image_url) {
        document.getElementById('adFormImage').value = p.image_url;
        const prev = document.getElementById('adImgPreview');
        const wrap = document.getElementById('adImgPreviewWrap');
        if (prev && wrap) { prev.src = p.image_url; wrap.style.display = 'block'; }
      }
      showToast('Mahsulotdan to‘ldirildi ✓');
    };
  }

  const imgInput = document.getElementById('adFormImage');
  if (imgInput) {
    imgInput.oninput = () => {
      const val = imgInput.value.trim();
      const prev = document.getElementById('adImgPreview');
      const wrap = document.getElementById('adImgPreviewWrap');
      if (prev && wrap) {
        if (val) { prev.src = val; wrap.style.display = 'block'; }
        else wrap.style.display = 'none';
      }
    };
  }

  const fileInput = document.getElementById('adFormFile');
  if (fileInput) {
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      showToast('Rasm yuklanmoqda...');
      try {
        const fd = new FormData();
        fd.append('file', file);
        const headers = {};
        if (INIT_DATA) headers['X-Telegram-Init-Data'] = INIT_DATA;
        const res = await fetch(API_BASE + '/api/products/upload-image', { method: 'POST', headers, credentials: 'include', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || 'Rasm yuklanmadi');
        document.getElementById('adFormImage').value = data.url;
        const prev = document.getElementById('adImgPreview');
        const wrap = document.getElementById('adImgPreviewWrap');
        if (prev && wrap) { prev.src = data.url; wrap.style.display = 'block'; }
        showToast('Rasm yuklandi ✓');
      } catch (e) {
        showToast(e.message);
      }
    };
  }

  const saveBtn = document.getElementById('saveAdBtn');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      const payload = {
        seller_id: document.getElementById('adFormSeller').value,
        title: document.getElementById('adFormTitle').value.trim(),
        body_text: document.getElementById('adFormBody').value.trim(),
        image_url: document.getElementById('adFormImage').value.trim() || null,
        cta_text: document.getElementById('adFormCtaText').value.trim() || '🛍 Do‘konni ko‘rish',
        cta_url: document.getElementById('adFormCtaUrl').value.trim() || null,
        is_active: document.getElementById('adFormActive').checked,
      };
      if (!payload.seller_id) { showToast('Sotuvchini tanlang'); return; }
      if (!payload.title) { showToast('Reklama sarlavhasini kiriting'); return; }
      if (!payload.body_text) { showToast('Reklama matnini kiriting'); return; }
      saveBtn.disabled = true;
      try {
        if (existing) {
          await api(`/api/ads/${existing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
          showToast('Reklama yangilandi ✓');
        } else {
          await api('/api/ads', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Yangi reklama yaratildi ✓');
        }
        closeModal();
        await loadAdExchange(true);
      } catch (e) {
        showToast(e.message);
        saveBtn.disabled = false;
      }
    };
  }
}
