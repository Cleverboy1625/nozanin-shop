/* Saroy Savdo UX Enhancements:
 * 1. Uzbek Latin/Cyrillic typo-tolerant (fuzzy) search
 * 2. Smart badges (ORIGINAL only when marked, YANGILIK <= 30 days, ARZONLASHDI for cheapest per category / discounted)
 * 3. Category-specific product attribute schemas
 * 4. Seller Storefront sheet (seller's own products only)
 * 5. In-app Buyer <-> Seller Live Chat (no leaving Telegram Mini App)
 * 6. Profile avatar upload (Customer & Staff)
 * 7. Reverse-geocoded auto-fill GPS location
 * 8. Payment method labels & smart product recommendations
 */

const PAYMENT_METHOD_META = {
  naqd: { label: 'Olganda naqd pulda', short: 'Naqd to‘lov', icon: '💵', desc: 'Buyurtmani qo‘lingizga olganda tekshirib naqd pulda to‘laysiz.' },
  karta: { label: 'Olganda karta orqali', short: 'Karta orqali', icon: '💳', desc: 'Yetkazib berishda kuryer kartasiga yoki terminal orqali to‘laysiz.' },
  click: { label: 'Click o‘tkazma (olganda)', short: 'Click', icon: '⚡', desc: 'Mahsulotni tekshirib olgach Click ilovasi orqali o‘tkazasiz.' },
  payme: { label: 'Payme o‘tkazma (olganda)', short: 'Payme', icon: '💠', desc: 'Mahsulotni tekshirib olgach Payme ilovasi orqali o‘tkazasiz.' },
};

function paymentMethodLabel(code) {
  return (PAYMENT_METHOD_META[String(code || 'naqd').toLowerCase()] || PAYMENT_METHOD_META.naqd).label;
}

/* === 1. UZBEK FUZZY SEARCH (LATIN + CYRILLIC + TYPO TOLERANCE) === */
const UZ_CYR_MAP = {
  а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'yo',ж:'j',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',
  о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'x',ц:'s',ч:'ch',ш:'sh',щ:'sh',ъ:'',ы:'i',ь:'',
  э:'e',ю:'yu',я:'ya',ў:'o',қ:'q',ғ:'g',ҳ:'h'
};

function normalizeUzSearch(raw) {
  const s = String(raw || '').toLowerCase();
  let out = '';
  for (let i = 0; i < s.length; i++) out += UZ_CYR_MAP[s[i]] !== undefined ? UZ_CYR_MAP[s[i]] : s[i];
  return out.replace(/['’‘ʻ`´"]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function foldUzPhonetic(w) {
  return w.replace(/h/g, 'x').replace(/q/g, 'k').replace(/(.)\1+/g, '$1').replace(/o/g, 'a');
}

function editDistUz(a, b) {
  const la = a.length, lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  const dp = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[la][lb];
}

function fuzzyMatchProduct(product, query) {
  const nq = normalizeUzSearch(query);
  if (!nq) return 100;
  const attrTxt = product.attributes ? Object.values(product.attributes).join(' ') : '';
  const sellerTxt = product.seller_info?.name || '';
  const hay = normalizeUzSearch([product.name, product.category, product.description, attrTxt, sellerTxt].join(' '));
  if (!hay) return 0;
  if (hay.includes(nq)) return hay.startsWith(nq) ? 100 : 94;

  const qTokens = nq.split(' ').filter(Boolean);
  const hTokens = hay.split(' ').filter(Boolean);
  if (!qTokens.length || !hTokens.length) return 0;

  let sum = 0;
  for (const qt of qTokens) {
    const qf = foldUzPhonetic(qt);
    let best = 0;
    for (const ht of hTokens) {
      if (ht === qt) { best = 100; break; }
      if (ht.startsWith(qt) || qt.startsWith(ht)) {
        const r = Math.min(qt.length, ht.length) / Math.max(qt.length, ht.length);
        if (r >= 0.5 || qt.length >= 3) { best = Math.max(best, Math.round(78 + r * 16)); continue; }
      }
      if (ht.includes(qt)) { best = Math.max(best, 82); continue; }
      const maxD = qt.length <= 3 ? 1 : qt.length <= 6 ? 2 : 3;
      const d = editDistUz(qt, ht);
      if (d <= maxD) {
        const sim = 1 - d / Math.max(qt.length, ht.length);
        if (sim >= 0.45) best = Math.max(best, Math.round(45 + sim * 40));
      }
      if (ht.length > qt.length && qt.length >= 4) {
        const pref = ht.slice(0, qt.length + 1);
        const pd = editDistUz(qt, pref);
        if (pd <= Math.min(2, maxD)) {
          const sim = 1 - pd / pref.length;
          best = Math.max(best, Math.round(48 + sim * 34));
        }
      }
      const hf = foldUzPhonetic(ht);
      if (qf.length >= 3 && hf.length >= 3) {
        if (hf.includes(qf)) best = Math.max(best, 76);
        else {
          const fd = editDistUz(qf, hf);
          if (fd <= (qf.length <= 5 ? 1 : 2)) {
            const sim = 1 - fd / Math.max(qf.length, hf.length);
            if (sim >= 0.5) best = Math.max(best, Math.round(46 + sim * 34));
          }
        }
      }
    }
    if (best < 42) return 0;
    sum += best;
  }
  return Math.round(sum / qTokens.length);
}

/* === 2. SMART PRODUCT BADGES === */
function computeCategoryMinPrices(list) {
  const map = {};
  for (const p of list || []) {
    if (!p.variants || !p.variants.length) continue;
    const mp = Math.min(...p.variants.map(v => Number(v.price || 0)).filter(n => n > 0));
    if (!Number.isFinite(mp) || mp <= 0) continue;
    if (!map[p.category] || mp < map[p.category]) map[p.category] = mp;
  }
  return map;
}

function getSmartProductFlags(p, allList) {
  const isOriginal = Boolean(p.is_original);
  const createdMs = Date.parse(p.created_at || '');
  const isNew = p.is_new !== undefined
    ? Boolean(p.is_new)
    : (Number.isFinite(createdMs) ? (Date.now() - createdMs) <= 30 * 24 * 60 * 60 * 1000 : false);
  const minP = (p.variants && p.variants.length) ? Math.min(...p.variants.map(v => Number(v.price || 0))) : 0;
  let isCheapest = Boolean(p.is_cheapest_in_category);
  if (!isCheapest && allList && allList.length && minP > 0) {
    const cMap = computeCategoryMinPrices(allList);
    if (cMap[p.category] && minP <= Math.round(cMap[p.category] * 1.05)) isCheapest = true;
  }
  const hasDiscount = (p.variants || []).some(v => v.old_price && v.old_price > v.price);
  return { isOriginal, isNew, isCheapest, isArzonlashdi: isCheapest || hasDiscount };
}

/* === 3. CATEGORY-SPECIFIC PRODUCT ATTRIBUTE SCHEMAS === */
const CLIENT_CATEGORY_SCHEMAS = {
  kiyim: {
    variantLabelTitle: 'O‘lcham',
    variantPlaceholder: 'S / M / L / XL',
    namePlaceholder: 'Masalan: Ipak ko‘ylak yoki Sport xudi',
    descPlaceholder: 'Mato sifati, bichimi va kiyish qulayligi haqida yozing...',
    defaultEmoji: '👗',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Masalan: Sado, Zara, Mahalliy', icon: '🏷️' },
      { key: 'mato', label: 'Asosiy mato', placeholder: '100% paxta, ipak, trikotaj', icon: '🧵' },
      { key: 'mavsum', label: 'Mavsum', placeholder: 'Bahor-yoz / Kuz-qish / Barcha mavsum', icon: '🌤️' },
      { key: 'jins', label: 'Kimlar uchun', placeholder: 'Ayollar / Erkaklar / Uniseks', icon: '👤' },
      { key: 'bichim', label: 'Bichim (fason)', placeholder: 'Oversize / Klassik / Erkin', icon: '📐' },
    ],
  },
  parfyum: {
    variantLabelTitle: 'Hajm (ml)',
    variantPlaceholder: '50 ml / 100 ml',
    namePlaceholder: 'Masalan: Atirgul Elixir EDP 50 ml',
    descPlaceholder: 'Ifor xarakteri, qaysi holatlar uchun mosligi haqida yozing...',
    defaultEmoji: '✨',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Masalan: Chanel, Dior, Lattafa', icon: '🏷️' },
      { key: 'turi', label: 'Konsentratsiya', placeholder: 'EDP / EDT / Extrait de Parfum', icon: '💧' },
      { key: 'notalar', label: 'Asosiy notalar', placeholder: 'Atirgul, vanil, mushk, bergamot', icon: '🌸' },
      { key: 'chidamlilik', label: 'Chidamliligi', placeholder: '8–12 soat / 24 soatgacha', icon: '⏳' },
      { key: 'davlat', label: 'Ishlab chiqarilgan davlat', placeholder: 'Fransiya / BAA / Turkiya', icon: '🌍' },
    ],
  },
  poyabzal: {
    variantLabelTitle: 'O‘lcham',
    variantPlaceholder: '37 / 38 / 41 / 42',
    namePlaceholder: 'Masalan: Cloud Runner oq krossovka',
    descPlaceholder: 'Qolipi, yengilligi va yurishdagi qulayligi haqida yozing...',
    defaultEmoji: '👟',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Masalan: Nike, Adidas, Sado', icon: '🏷️' },
      { key: 'material', label: 'Ustki material', placeholder: 'Tabiiy charm / Zamsh / Nafas oluvchi to‘r', icon: '🧵' },
      { key: 'taglik', label: 'Taglik turi', placeholder: 'Yengil EVA / Kauchuk / Ortopedik', icon: '🦶' },
      { key: 'mavsum', label: 'Mavsum', placeholder: 'Bahor-kuz / Yozgi / Qishki', icon: '🌤️' },
      { key: 'jins', label: 'Kimlar uchun', placeholder: 'Ayollar / Erkaklar / Uniseks', icon: '👤' },
    ],
  },
  aksessuar: {
    variantLabelTitle: 'Variant / O‘lcham',
    variantPlaceholder: 'Standart / Katta',
    namePlaceholder: 'Masalan: Klassik charm sumka',
    descPlaceholder: 'Dizayni, bo‘limlari va kundalik foydalanish qulayligi...',
    defaultEmoji: '👜',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Masalan: Guess, Coach, Mahalliy', icon: '🏷️' },
      { key: 'material', label: 'Material', placeholder: 'Eko-charm / Tabiiy charm / Kumush 925', icon: '💎' },
      { key: 'olcham', label: 'O‘lchamlari', placeholder: 'Masalan: 24×18×9 sm', icon: '📏' },
      { key: 'komplekt', label: 'To‘plam (komplekt)', placeholder: 'Sovg‘a qutisi, kamar, g‘ilof', icon: '🎁' },
    ],
  },
  kosmetika: {
    variantLabelTitle: 'Hajm / Rang',
    variantPlaceholder: '30 ml / 01 Nude',
    namePlaceholder: 'Masalan: Namlantiruvchi gialuron zardob',
    descPlaceholder: 'Qo‘llash tartibi va teriga beradigan natijasi haqida yozing...',
    defaultEmoji: '💄',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Masalan: COSRX, L‘Oréal, Laneige', icon: '🏷️' },
      { key: 'teri_turi', label: 'Teri turi', placeholder: 'Barcha turlar / Quruq / Yog‘li / Nozik', icon: '✨' },
      { key: 'tarkib', label: 'Asosiy tarkib', placeholder: 'Gialuron kislotasi, vitamin C', icon: '🧪' },
      { key: 'davlat', label: 'Ishlab chiqarilgan davlat', placeholder: 'Janubiy Koreya / Fransiya', icon: '🌍' },
      { key: 'muddat', label: 'Yaroqlilik muddati', placeholder: '24 oy / 2028-yilgacha', icon: '📅' },
    ],
  },
  uy: {
    variantLabelTitle: 'O‘lcham / To‘plam',
    variantPlaceholder: '1 dona / 6 talik',
    namePlaceholder: 'Masalan: Aromatik sham va keramika vaza',
    descPlaceholder: 'Uy interyeridagi ko‘rinishi va amaliy foydasi haqida yozing...',
    defaultEmoji: '🏡',
    fields: [
      { key: 'material', label: 'Material', placeholder: 'Keramika / Tabiiy yog‘och / Paxta', icon: '🪵' },
      { key: 'olcham', label: 'O‘lchamlari', placeholder: 'Masalan: 30×20 sm', icon: '📏' },
      { key: 'ishlab_chiqaruvchi', label: 'Ishlab chiqaruvchi', placeholder: 'Turkiya / O‘zbekiston', icon: '🏭' },
      { key: 'kafolat', label: 'Kafolat', placeholder: '6 oy / 1 yil', icon: '🛡️' },
    ],
  },
};

function getClientCategorySchema(slug) {
  return CLIENT_CATEGORY_SCHEMAS[String(slug || '').toLowerCase()] || {
    slug: 'boshqa',
    variantLabelTitle: 'Variant / O‘lcham',
    variantPlaceholder: 'Standart',
    namePlaceholder: 'Mahsulot nomini kiriting',
    descPlaceholder: 'Mahsulot afzalliklari va xususiyatlari haqida yozing...',
    defaultEmoji: '🛍️',
    fields: [
      { key: 'brend', label: 'Brend', placeholder: 'Brend nomi', icon: '🏷️' },
      { key: 'material', label: 'Material / Tarkib', placeholder: 'Asosiy material', icon: '🧵' },
      { key: 'davlat', label: 'Ishlab chiqarilgan davlat', placeholder: 'O‘zbekiston / Turkiya', icon: '🌍' },
      { key: 'kafolat', label: 'Kafolat', placeholder: 'Masalan: 6 oy', icon: '🛡️' },
    ],
  };
}

/* === 4. SMART PRODUCT RECOMMENDATIONS === */
function getSmartRecommendations(prod, allProducts) {
  if (!prod || !Array.isArray(allProducts)) return [];
  const basePrice = prod.variants?.length ? Math.min(...prod.variants.map(v => Number(v.price || 0))) : 0;
  const others = allProducts.filter(p => p.id !== prod.id && p.variants && p.variants.length);
  const scored = others.map(p => {
    let score = 0;
    if (p.category === prod.category) score += 50;
    if (prod.seller_id && p.seller_id === prod.seller_id) score += 18;
    const pPrice = Math.min(...p.variants.map(v => Number(v.price || 0)));
    if (basePrice > 0 && pPrice > 0) {
      const diffRatio = Math.abs(pPrice - basePrice) / Math.max(basePrice, pPrice);
      score += Math.round((1 - diffRatio) * 20);
    }
    // Slight deterministic per-product tiebreaker so recommendations visibly change for every product!
    let h = 0;
    const key = `${prod.id}:${p.id}`;
    for (let i = 0; i < key.length; i++) h = ((h << 5) - h + key.charCodeAt(i)) | 0;
    score += (Math.abs(h) % 15);
    return { p, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 6).map(x => x.p);
}

/* === 5. REVERSE GEOCODING AUTO-FILL LOCATION === */
async function resolveCoordsToAddress(lat, lng) {
  try {
    const res = await api(`/api/geo/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    if (res && res.address) return res.address;
  } catch (e) {}
  return `Toshkent (GPS: ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)})`;
}

/* === 6. PROFILE AVATAR UPLOAD (CUSTOMER & STAFF) === */
function triggerProfileAvatarUpload(onUploaded) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.onchange = async () => {
    const raw = input.files?.[0];
    if (!raw) return;
    showToast('Profil rasmi yuklanmoqda...');
    try {
      const file = typeof compressImageForUpload === 'function' ? await compressImageForUpload(raw) : raw;
      const fd = new FormData();
      fd.append('file', file);
      const headers = {};
      if (INIT_DATA) headers['X-Telegram-Init-Data'] = INIT_DATA;
      const res = await fetch(API_BASE + '/api/users/me/avatar', { method: 'POST', headers, credentials: 'include', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Rasm yuklanmadi');
      if (customerProfile) customerProfile.avatar_url = data.avatar_url;
      showToast('Profil rasmi yangilandi ✓');
      if (typeof onUploaded === 'function') onUploaded(data.avatar_url);
    } catch (e) {
      showToast(e.message || 'Rasm yuklashda xatolik');
    }
  };
  input.click();
}

/* === 7. SELLER STOREFRONT VIEW === */
async function openSellerStorefront(sellerId) {
  const sheetEl = document.getElementById('sheet');
  if (!sheetEl) return;
  if (typeof detailRefreshInterval !== 'undefined' && detailRefreshInterval) {
    clearInterval(detailRefreshInterval);
    detailRefreshInterval = null;
  }
  sheetEl.classList.add('uz-canvas');
  sheetEl.innerHTML = `<div class="loading-wrap" style="padding:48px 16px;">Sotuvchi do‘koni yuklanmoqda...</div>`;
  document.getElementById('overlay').classList.add('show');
  sheetEl.scrollTop = 0;

  try {
    const data = await api(`/api/chat/sellers/${encodeURIComponent(sellerId || 'store')}`);
    const s = data.seller;
    const sellerProds = data.products || [];
    const initials = (s.name || 'S').slice(0, 2).toUpperCase();

    sheetEl.innerHTML = `
      <div class="uz-co-header">
        <button type="button" id="closeSheet" aria-label="Orqaga">‹</button>
        <h2>Sotuvchi do‘koni</h2>
      </div>
      <div class="uz-co-body">
        <section class="uz-pd-card seller-sf-hero">
          <div style="display:flex;align-items:center;gap:14px;">
            <div class="seller-sf-avatar">
              ${s.avatar_url ? `<img src="${escapeHtml(s.avatar_url)}" alt="">` : escapeHtml(initials)}
            </div>
            <div style="min-width:0;flex:1;">
              <div style="font-size:18px;font-weight:800;color:var(--ink);">${escapeHtml(s.name)}</div>
              <div style="font-size:12.5px;color:var(--muted);margin-top:3px;">
                <span style="color:#FFB54C;">★</span> <b>${Number(s.rating || 4.9).toFixed(1)}</b> · ${s.products_count} ta mahsulot · ${escapeHtml(s.address || 'Toshkent')}
              </div>
              <div style="margin-top:6px;">
                <span class="status-pill status-yetkazildi">✓ Tasdiqlangan sotuvchi</span>
              </div>
            </div>
          </div>
          <div style="display:flex;gap:8px;margin-top:14px;">
            <button type="button" class="btn-primary" id="sfChatSellerBtn" style="margin:0;flex:1;">💬 Sotuvchiga yozish</button>
          </div>
        </section>

        <section class="uz-pd-card">
          <div class="uz-sec-h"><span>Sotuvchining mahsulotlari (${sellerProds.length})</span></div>
          ${sellerProds.length ? `
            <div class="grid">
              ${sellerProds.map(p => {
                const minP = p.variants?.length ? Math.min(...p.variants.map(v => v.price)) : 0;
                const flags = getSmartProductFlags(p, sellerProds);
                return `
                  <div class="card" data-sf-prod="${p.id}" style="border:1px solid var(--line);">
                    <div class="thumb">
                      ${p.image_url ? `<img src="${escapeHtml(p.image_url)}" alt="" loading="lazy">` : p.emoji}
                      ${flags.isOriginal ? `<span class="orig-badge-card">✓ ORIGINAL</span>` : ''}
                    </div>
                    <div class="info">
                      <div class="from">${money(minP)}</div>
                      ${flags.isArzonlashdi ? `<div class="arzon-tag">ARZONLASHDI</div>` : ''}
                      <div class="name">${escapeHtml(p.name)}</div>
                      ${flags.isNew ? `<div class="new-tag">✦ YANGILIK</div>` : ''}
                    </div>
                  </div>`;
              }).join('')}
            </div>
          ` : `<div class="empty-state" style="padding:20px;">Bu sotuvchida hozircha mahsulot yo‘q</div>`}
        </section>
      </div>
    `;
    document.getElementById('closeSheet').onclick = closeSheet;
    document.getElementById('sfChatSellerBtn').onclick = () => openSellerChat(s.id, null);
    sheetEl.querySelectorAll('[data-sf-prod]').forEach(el => {
      el.onclick = () => {
        const pid = el.dataset.sfProd;
        const found = sellerProds.find(x => x.id === pid);
        if (found) {
          const idx = products.findIndex(x => x.id === pid);
          if (idx === -1) products.push(found);
          else products[idx] = found;
        }
        openProduct(pid, { resetStack: true });
      };
    });
  } catch (e) {
    sheetEl.innerHTML = `
      <div class="uz-co-header"><button type="button" id="closeSheet">‹</button><h2>Sotuvchi do‘koni</h2></div>
      <div class="empty-state" style="padding:40px 16px;"><div class="big">⚠️</div>${escapeHtml(e.message)}</div>`;
    document.getElementById('closeSheet').onclick = closeSheet;
  }
}

/* === 8. IN-APP BUYER <-> SELLER LIVE CHAT === */
let activeChatPollTimer = null;

function stopChatPolling() {
  if (activeChatPollTimer) {
    clearInterval(activeChatPollTimer);
    activeChatPollTimer = null;
  }
}

async function openSellerChat(sellerId, productId) {
  if (!INIT_DATA) {
    showToast('Sotuvchi bilan yozishish uchun ilovani Telegram bot orqali oching');
    return;
  }
  const sheetEl = document.getElementById('sheet');
  if (!sheetEl) return;
  if (typeof detailRefreshInterval !== 'undefined' && detailRefreshInterval) {
    clearInterval(detailRefreshInterval);
    detailRefreshInterval = null;
  }
  stopChatPolling();
  sheetEl.classList.add('uz-canvas');
  sheetEl.innerHTML = `<div class="loading-wrap" style="padding:48px 16px;">Chat ochilmoqda...</div>`;
  document.getElementById('overlay').classList.add('show');

  try {
    const created = await api('/api/chat/threads', {
      method: 'POST',
      body: JSON.stringify({ seller_id: sellerId || 'store', product_id: productId || null }),
    });
    await openChatThreadModal(created.thread.id, 'buyer');
  } catch (e) {
    sheetEl.innerHTML = `
      <div class="uz-co-header"><button type="button" id="closeSheet">‹</button><h2>Sotuvchi bilan chat</h2></div>
      <div class="empty-state" style="padding:40px 16px;"><div class="big">⚠️</div>${escapeHtml(e.message)}</div>`;
    document.getElementById('closeSheet').onclick = closeSheet;
  }
}

async function openChatThreadModal(threadId, forcedRole) {
  const sheetEl = document.getElementById('sheet');
  if (!sheetEl) return;
  stopChatPolling();
  sheetEl.classList.add('uz-canvas');
  document.getElementById('overlay').classList.add('show');

  let currentData = null;

  function renderMessagesOnly(msgs, viewerRole) {
    const listEl = document.getElementById('chatMsgList');
    if (!listEl) return;
    const atBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 90;
    if (!msgs.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:36px 16px;"><div class="big">💬</div>Savolingizni yozing — sotuvchi ilova ichida javob qaytaradi!</div>`;
      return;
    }
    listEl.innerHTML = msgs.map(m => {
      const mine = m.sender_role === viewerRole;
      const tStr = new Date(m.created_at).toLocaleTimeString('uz-UZ', { hour: '2-digit', minute: '2-digit' });
      return `
        <div class="chat-bubble-row ${mine ? 'mine' : 'theirs'}">
          <div class="chat-bubble">
            ${!mine ? `<div class="chat-sender">${escapeHtml(m.sender_name || (m.sender_role === 'seller' ? 'Sotuvchi' : 'Mijoz'))}</div>` : ''}
            <div class="chat-text">${escapeHtml(m.text)}</div>
            <div class="chat-time">${tStr}</div>
          </div>
        </div>`;
    }).join('');
    if (atBottom) listEl.scrollTop = listEl.scrollHeight;
  }

  try {
    currentData = await api(`/api/chat/threads/${threadId}/messages`);
    const viewerRole = forcedRole || currentData.viewer_role || 'buyer';
    const th = currentData.thread;
    const peerTitle = viewerRole === 'seller' ? (th.buyer_name || 'Mijoz') : (th.seller_name || 'Sotuvchi');

    sheetEl.innerHTML = `
      <div class="uz-co-header">
        <button type="button" id="closeChatBtn" aria-label="Orqaga">‹</button>
        <div style="min-width:0;flex:1;">
          <h2 style="font-size:15.5px;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(peerTitle)}</h2>
          <div style="font-size:11.5px;color:var(--muted);">${viewerRole === 'seller' ? 'Xaridor bilan suhbat' : 'Sotuvchi bilan onlayn chat'}</div>
        </div>
        ${viewerRole === 'buyer' ? `<button type="button" class="ad-pill-btn" id="chatOpenStoreBtn">🏪 Do‘kon</button>` : ''}
      </div>
      ${th.product ? `
        <div class="chat-prod-banner" id="chatProdBanner">
          ${th.product.image_url ? `<img src="${escapeHtml(th.product.image_url)}" alt="">` : `<span style="font-size:22px;">${th.product.emoji || '🛍'}</span>`}
          <div style="min-width:0;flex:1;">
            <div style="font-size:11px;color:var(--muted);">Mahsulot bo‘yicha savol</div>
            <div style="font-size:13px;font-weight:700;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(th.product.name)}</div>
          </div>
        </div>` : ''}
      <div id="chatMsgList" class="chat-msg-list"></div>
      <div class="chat-compose-bar">
        <input type="text" id="chatInput" placeholder="Xabar yozing..." maxlength="2000" autocomplete="off">
        <button type="button" class="chat-send-btn" id="chatSendBtn">➤</button>
      </div>
    `;

    renderMessagesOnly(currentData.messages || [], viewerRole);
    const listEl = document.getElementById('chatMsgList');
    if (listEl) listEl.scrollTop = listEl.scrollHeight;

    document.getElementById('closeChatBtn').onclick = () => {
      stopChatPolling();
      closeSheet();
      if (sellerMode && sellerTab === 'chatlar') loadSellerChatsTab();
    };
    const openStoreBtn = document.getElementById('chatOpenStoreBtn');
    if (openStoreBtn) openStoreBtn.onclick = () => { stopChatPolling(); openSellerStorefront(th.seller_id); };

    const sendNow = async () => {
      const inp = document.getElementById('chatInput');
      const btn = document.getElementById('chatSendBtn');
      const text = (inp?.value || '').trim();
      if (!text) return;
      btn.disabled = true;
      try {
        await api(`/api/chat/threads/${threadId}/messages`, {
          method: 'POST',
          body: JSON.stringify({ text, as_role: viewerRole }),
        });
        inp.value = '';
        const fresh = await api(`/api/chat/threads/${threadId}/messages`);
        renderMessagesOnly(fresh.messages || [], viewerRole);
        const le = document.getElementById('chatMsgList');
        if (le) le.scrollTop = le.scrollHeight;
      } catch (e) {
        showToast(e.message);
      } finally {
        btn.disabled = false;
        inp?.focus();
      }
    };

    document.getElementById('chatSendBtn').onclick = sendNow;
    document.getElementById('chatInput').onkeydown = (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); sendNow(); }
    };

    // Lightweight background poll that ONLY refreshes message list (NEVER touches #chatInput!)
    activeChatPollTimer = setInterval(async () => {
      if (!document.getElementById('chatMsgList')) { stopChatPolling(); return; }
      try {
        const fresh = await api(`/api/chat/threads/${threadId}/messages`);
        renderMessagesOnly(fresh.messages || [], viewerRole);
      } catch (e) {}
    }, 4500);
  } catch (e) {
    sheetEl.innerHTML = `
      <div class="uz-co-header"><button type="button" id="closeSheet">‹</button><h2>Chat</h2></div>
      <div class="empty-state" style="padding:40px 16px;"><div class="big">⚠️</div>${escapeHtml(e.message)}</div>`;
    document.getElementById('closeSheet').onclick = closeSheet;
  }
}

async function openBuyerChatsModal() {
  const sheetEl = document.getElementById('sheet');
  if (!sheetEl) return;
  sheetEl.classList.add('uz-canvas');
  sheetEl.innerHTML = `<div class="loading-wrap" style="padding:48px 16px;">Suhbatlar yuklanmoqda...</div>`;
  document.getElementById('overlay').classList.add('show');
  try {
    const data = await api('/api/chat/threads?scope=buyer');
    const threads = data.threads || [];
    sheetEl.innerHTML = `
      <div class="uz-co-header">
        <button type="button" id="closeSheet">‹</button>
        <h2>💬 Sotuvchilar bilan chatlarim</h2>
      </div>
      <div class="uz-co-body">
        ${threads.length ? threads.map(t => `
          <button type="button" class="chat-thread-card" data-open-thread="${t.id}">
            <div class="chat-thread-av">${t.seller_avatar ? `<img src="${escapeHtml(t.seller_avatar)}" alt="">` : escapeHtml((t.seller_name || 'S').slice(0,2).toUpperCase())}</div>
            <div style="min-width:0;flex:1;text-align:left;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <b style="font-size:14px;color:var(--ink);">${escapeHtml(t.seller_name)}</b>
                ${t.unread ? `<span class="chat-unread-pill">${t.unread}</span>` : ''}
              </div>
              <div style="font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">${escapeHtml(t.last_message || 'Suhbat boshlandi')}</div>
            </div>
          </button>
        `).join('') : `<div class="studio-card"><div class="empty-state" style="padding:28px 12px;"><div class="big">💬</div>Hozircha sotuvchilar bilan yozishmalaringiz yo‘q.<br><small>Istalgan mahsulot ichidan «Sotuvchidan so‘rash» tugmasini bosing.</small></div></div>`}
      </div>
    `;
    document.getElementById('closeSheet').onclick = closeSheet;
    sheetEl.querySelectorAll('[data-open-thread]').forEach(btn => {
      btn.onclick = () => openChatThreadModal(btn.dataset.openThread, 'buyer');
    });
  } catch (e) {
    sheetEl.innerHTML = `<div class="uz-co-header"><button type="button" id="closeSheet">‹</button><h2>Chatlar</h2></div><div class="empty-state">${escapeHtml(e.message)}</div>`;
    document.getElementById('closeSheet').onclick = closeSheet;
  }
}

async function loadSellerChatsTab() {
  const box = document.getElementById('sellerBody');
  if (!box || sellerTab !== 'chatlar') return;
  box.innerHTML = `<div class="loading-wrap">Mijozlar chatlari yuklanmoqda...</div>`;
  try {
    const data = await api('/api/chat/threads?scope=seller');
    const threads = data.threads || [];
    box.innerHTML = `
      <div class="studio-card">
        <div class="studio-card-head">
          <div>
            <div class="studio-card-title">💬 Mijozlar savollari (${threads.length})</div>
            <div class="studio-card-sub">Ilovadan chiqmasdan mijozlarga tezkor javob yozing</div>
          </div>
          <button type="button" class="ad-pill-btn" id="refreshSellerChats">↻ Yangilash</button>
        </div>
        ${threads.length ? `
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${threads.map(t => `
              <button type="button" class="chat-thread-card" data-seller-thread="${t.id}">
                <div class="chat-thread-av">${t.buyer_avatar ? `<img src="${escapeHtml(t.buyer_avatar)}" alt="">` : escapeHtml((t.buyer_name || 'M').slice(0,2).toUpperCase())}</div>
                <div style="min-width:0;flex:1;text-align:left;">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <b style="font-size:14px;color:var(--ink);">${escapeHtml(t.buyer_name)}</b>
                    ${t.unread ? `<span class="chat-unread-pill">${t.unread} yangi</span>` : ''}
                  </div>
                  ${t.product ? `<div style="font-size:11.5px;color:var(--uzum);font-weight:600;margin-top:2px;">📦 ${escapeHtml(t.product.name)}</div>` : ''}
                  <div style="font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">${escapeHtml(t.last_message || 'Yangi suhbat')}</div>
                </div>
              </button>
            `).join('')}
          </div>
        ` : `<div class="empty-state" style="padding:28px 12px;"><div class="big">💬</div>Hozircha mijozlardan yangi xabarlar yo‘q.</div>`}
      </div>
    `;
    const refBtn = document.getElementById('refreshSellerChats');
    if (refBtn) refBtn.onclick = loadSellerChatsTab;
    box.querySelectorAll('[data-seller-thread]').forEach(btn => {
      btn.onclick = () => openChatThreadModal(btn.dataset.sellerThread, 'seller');
    });
  } catch (e) {
    box.innerHTML = `<div class="studio-card"><div class="empty-state"><div class="big">⚠️</div>${escapeHtml(e.message)}</div></div>`;
  }
}


/* === 9. PUBLIC OFFER, RETURN POLICY & DELIVERY TERMS === */
function buildLegalPolicyHtml() {
  const s = typeof storeSettings !== 'undefined' && storeSettings ? storeSettings : {};
  const storeName = escapeHtml(s.store_name || 'Saroy Savdo');
  const phone = escapeHtml(s.phone || '+998 90 000 00 00');
  const tgHandle = escapeHtml(s.telegram_username || '@Tez_ShopBot');
  const address = escapeHtml(s.address || 'Toshkent sh.');
  const workHours = escapeHtml(s.work_hours || '09:00 – 20:00');
  const deliveryNote = escapeHtml(s.delivery_note || '1 kunda yetkazish');

  return `
    <div class="detail-section">
      <div class="detail-section-head"><h3>1. Ommaviy oferta</h3><span class="detail-tag">Asosiy</span></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.6;">
        Ushbu hujjat <b>${storeName}</b> Telegram Mini App platformasida mahsulot sotib olish tartibini belgilaydi. Buyurtmani tasdiqlash orqali xaridor quyidagi yetkazib berish, to‘lov va qaytarish shartlariga rozilik bildiradi.
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-section-head"><h3>2. Yetkazib berish va to‘lov</h3><span class="detail-tag">🚚</span></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.6;">
        • <b>Yetkazish muddati:</b> ${deliveryNote} (Toshkent shahrida 1–2 kun, viloyatlarga 2–5 ish kuni).<br>
        • <b>To‘lov turlari:</b> Mahsulotni qo‘lingizga olib tekshirgandan so‘ng <b>naqd pulda</b>, <b>karta</b>, <b>Click</b> yoki <b>Payme</b> o‘tkazmasi orqali to‘lanadi.<br>
        • <b>Bekor qilish:</b> Buyurtma berilgandan so‘ng 6 soat ichida «Buyurtmalarim» bo‘limidan bepul bekor qilish mumkin.
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-section-head"><h3>3. Qaytarish va almashtirish</h3><span class="detail-tag">3 kun</span></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.6;">
        • <b>Qaytarish muddati:</b> Mahsulotni qabul qilib olgandan so‘ng <b>3 kun (72 soat)</b> ichida almashtirish yoki qaytarish mumkin.<br>
        • <b>Shartlari:</b> Tovar ishlatilmagan, zavod yorlig‘i (birka) va qadog‘i buzilmagan holatda bo‘lishi kerak.<br>
        • <b>Nuqsonli mahsulot:</b> Ishlab chiqarish nuqsoni aniqlansa, yetkazib berish xarajatisiz bepul almashtiriladi yoki puli to‘liq qaytariladi.<br>
        • <b>Istisno:</b> Qadog‘i ochilgan parfyumeriya va shaxsiy gigiyena/kosmetika mahsulotlari qaytarilmaydi.
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-section-head"><h3>4. Maxfiylik siyosati</h3><span class="detail-tag">🔒</span></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.6;">
        Ismingiz, telefon raqamingiz, yetkazish manzili va GPS lokatsiya faqat buyurtmani bajarish va kuryerga yetkazish uchun ishlatiladi. Ma’lumotlaringiz uchinchi shaxslarga berilmaydi.
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-section-head"><h3>5. Bog‘lanish va murojaatlar</h3><span class="detail-tag">${workHours}</span></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.65;">
        📞 Telefon: <b>${phone}</b><br>
        💬 Telegram: <b>${tgHandle}</b><br>
        📍 Manzil: <b>${address}</b>
      </div>
    </div>
  `;
}

function openLegalPolicyModal() {
  const sheetEl = document.getElementById('sheet');
  if (!sheetEl) return;
  sheetEl.classList.add('uz-canvas');
  sheetEl.innerHTML = `
    <div class="uz-co-header">
      <button type="button" id="closeSheet" aria-label="Orqaga">‹</button>
      <h2>📜 Oferta va qaytarish shartlari</h2>
    </div>
    <div class="uz-co-body">${buildLegalPolicyHtml()}</div>
  `;
  document.getElementById('closeSheet').onclick = closeSheet;
  document.getElementById('overlay').classList.add('show');
  sheetEl.scrollTop = 0;
}
