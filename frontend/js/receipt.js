/* Electronic Order Receipt modal (Print/PDF + Telegram send) */
function openOrderReceipt(orderId) {
  const order = (orders || []).find(o => o.id === orderId);
  if (!order) {
    showToast('Buyurtma topilmadi');
    return;
  }
  const storeName = (typeof storeSettings !== 'undefined' && storeSettings.store_name) ? storeSettings.store_name : 'Mahliyo';
  const storePhone = (typeof storeSettings !== 'undefined' && storeSettings.phone) ? storeSettings.phone : '';
  const storeTg = (typeof storeSettings !== 'undefined' && storeSettings.telegram_username) ? storeSettings.telegram_username : '';
  const createdStr = new Date(order.created_at).toLocaleString(currentLang === 'ru' ? 'ru-RU' : 'uz-UZ');

  document.getElementById('sheet').innerHTML = `
    <button class="close" id="closeSheet">✕</button>
    <h2>${t('receipt_title')}</h2>
    <div class="sub">№ ${escapeHtml(order.id.slice(0, 8))} · ${escapeHtml(createdStr)}</div>
    <div class="receipt-card" id="receiptPrintArea">
      <div class="receipt-head">
        <h3>${escapeHtml(storeName)}</h3>
        <p>${escapeHtml(storePhone)} ${storeTg ? '· ' + escapeHtml(storeTg) : ''}</p>
      </div>
      <div class="receipt-row"><span>Buyurtma</span><strong>№ ${escapeHtml(order.id.slice(0, 8))}</strong></div>
      <div class="receipt-row"><span>Sana</span><strong>${escapeHtml(createdStr)}</strong></div>
      <div class="receipt-row"><span>Holat</span><strong>${escapeHtml(statusText(order.status))}</strong></div>
      <div class="receipt-row"><span>Mijoz</span><strong>${escapeHtml(order.customer_name)}</strong></div>
      <div class="receipt-row"><span>Telefon</span><strong>${escapeHtml(order.customer_phone)}</strong></div>
      ${order.customer_address ? `<div class="receipt-row"><span>Manzil</span><strong style="text-align:right;max-width:65%;">${escapeHtml(order.customer_address)}</strong></div>` : ''}
      <div class="receipt-row"><span>Yetkazish</span><strong>${escapeHtml(order.delivery_date)}</strong></div>
      <div class="receipt-divider"></div>
      ${(order.items || []).map(it => `
        <div class="receipt-row">
          <span>${escapeHtml(it.product_name)} (${escapeHtml(it.variant_label)}) × ${it.qty}</span>
          <strong>${money(it.price * it.qty)}</strong>
        </div>
      `).join('')}
      ${order.discount_amount ? `<div class="receipt-row" style="color:var(--ok);"><span>Chegirma${order.promo_code ? ' (' + escapeHtml(order.promo_code) + ')' : ''}</span><strong>-${money(order.discount_amount)}</strong></div>` : ''}
      <div class="receipt-divider"></div>
      <div class="receipt-row"><span>To'lov turi</span><strong>${t('payment_cash')}</strong></div>
      <div class="receipt-total"><span>${t('total')}</span><span>${money(order.total)}</span></div>
    </div>
    <div class="receipt-actions">
      <button type="button" class="btn-secondary" id="printReceiptBtn">${t('receipt_print')}</button>
      <button type="button" class="btn-primary" id="tgReceiptBtn">${t('receipt_telegram')}</button>
    </div>
  `;
  document.getElementById('overlay').classList.add('show');
  if (typeof updateBackButtons === 'function') updateBackButtons();
  document.getElementById('closeSheet').onclick = closeSheet;
  document.getElementById('printReceiptBtn').onclick = () => window.print();
  document.getElementById('tgReceiptBtn').onclick = async () => {
    const btn = document.getElementById('tgReceiptBtn');
    try {
      btn.disabled = true;
      await api(`/api/orders/${order.id}/send-receipt`, { method: 'POST' });
      showToast(t('receipt_sent'));
    } catch (e) {
      showToast(e.message || 'Xatolik yuz berdi');
    } finally {
      btn.disabled = false;
    }
  };
}
