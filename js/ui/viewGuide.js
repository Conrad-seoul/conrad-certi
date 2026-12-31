/* Static "사용자 가이드" view — function-flow reference for the certificate ledger. No role
   split (unlike the COMP Voucher app): this is a shared department login, so the guide is
   organized by accounting flow instead (issue -> redeem -> void/refund -> expiry -> grace ->
   extend -> integrity/misc). Content mirrors user_manual.md, condensed to numbered steps.
   Step bodies exist in both Korean and English (CONTENT.ko / CONTENT.en); the language
   toggle triggers router.refresh(), which re-runs render() with the current language. */
window.CertApp = window.CertApp || {};
CertApp.viewGuide = (function () {
  var t = CertApp.i18n.t;

  var CONTENT = {
    ko: {
      issue: { steps: [
        ['증서 목록 → + 새 증서 발행', '연번 여러 장(권장) 또는 1장씩 발행을 선택합니다.'],
        ['연번 여러 장: 종류 선택 → 시작 증서번호 + 수량 입력', '예상 번호 대역이 실시간으로 표시됩니다. 금액·발행일·결제수단·비고를 입력한 뒤 [생성].'],
        ['자동 계산 · 자동 제안', '발행일을 고르면 종류별 유효기간이 자동 지정됩니다(서비스 1년 · 상품권 5년). 번호 입력칸에서 <b>Tab</b>을 누르면 마지막 번호 다음 번호가 자동으로 채워집니다.'],
        ['목록 검토 후 [전체 등록]', '하단 목록의 내용을 확인하고 최종 저장합니다.']
      ] },
      redeem: { steps: [
        ['증서 목록에서 대상 선택 → [사용 처리]', '체크박스로 선택 후 상단 툴바에서 진행합니다.'],
        ['정상 사용', '사용일을 입력하면 매출금액(B) = 면가(A), 잡이익(C) = 0원으로 처리됩니다.'],
        ['만료 후 사용 (Late Use)', '유효기간이 지난 서비스 증서는 매출(B) 90% / 잡이익(C) 10%로 자동 분할됩니다. <b>매출등록일</b> 입력 필수.'],
        ['잔액 환급 (금액권, 60% 이상 사용 시)', '사용액은 매출금액(B)에, 남은 잔액은 환불액(D)에 입력합니다(면가 A = B + C + D).'],
        ['비고 입력 후 [일괄 처리]', '영수증 번호나 객실 번호 등 식별 값을 비고(Bill No.)에 남깁니다.']
      ] },
      void: { steps: [
        ['ACTIVE(유효) 증서 선택 → [취소/환불]', ''],
        ['미판매 취소 (Misprint)', '오발행 파기용입니다. 금액 이동이 없으므로 환불액은 0원 처리됩니다.'],
        ['판매 후 환불 (Refund)', '전액 환불하거나, 위약금 10%를 차감해 면가의 90%만 환불액(D)으로 지급하고 10%는 잡이익(C)으로 계상합니다(미리보기로 확인 가능).'],
        ['환불일 선택 후 [일괄 처리]', '']
      ] },
      expiry: { steps: [
        ['만료 대기열 메뉴로 이동', 'FORECAST 테이블에서 올해 누적 전환 · 대기 중 · 향후 만료 예정 현황을 확인합니다.'],
        ['선택 처리 또는 전체 일괄 처리', '특정 건만 [선택 항목 인식 처리]하거나, [전체 연말 일괄 인식 처리]로 대기 중인 모든 건을 100% 잡이익(C)으로 일괄 마감합니다(상태 = \'잡이익 전환\').']
      ], note: '주로 분기 · 연말 회계 마감 시 수행하는 작업입니다.' },
      grace: { steps: [
        ['대상: 잡이익 전환된 서비스 증서', '이미 연말 잡이익으로 100% 마감된 서비스 증서에 한해, 발행일로부터 5년(소멸시효) 이내 고객이 예외적으로 사용을 요청하는 경우 적용합니다.'],
        ['증서 목록에서 대상 선택(상태 = \'잡이익 전환\') → [잡이익 환원]', '고객 사용일을 입력하면 완료됩니다.'],
        ['회계 처리 결과', '기존 100% 잡이익(C) 중 90%는 매출(B)로 반제 전환, 10%만 잡이익(C)으로 최종 확정됩니다. 원장(잡이익 원장)에 자동 기록되며 상태는 \'잡이익 환원\'으로 바뀝니다.']
      ], note: '⚠ Gift 상품권은 예외 규정이 없어 환원 불가하며, 발행일로부터 5년이 완전히 지난 서비스 증서도 소멸시효 완성으로 환원할 수 없습니다.' },
      extend: { steps: [
        ['만료 대기열 또는 증서 목록에서 [유효기간 연장]', '부득이한 사유로 만료 전 유효기간을 늘려줘야 할 때 사용합니다.'],
        ['새 만료일(미래 날짜) + Mate Approval # 입력', '관리자 승인번호를 함께 입력한 뒤 [연장]을 클릭합니다.'],
        ['결과', '만료 대기열에서 제외되며 다시 ACTIVE(유효) 상태로 복원됩니다.']
      ] },
      general: { steps: [
        ['관리자 모드', '일반 사용자에게는 개요 · 증서 목록 · 사용자 가이드만 보이고, 증서 목록에서는 발행 · 사용 처리 · 취소/환불만 할 수 있습니다. 나머지 메뉴와 기능(잠금 해제 수정, 일괄 필드 변경, 잡이익 환원, 삭제, 유효기간 연장 등)은 사이드바 하단 [🔒 관리자 모드]에서 비밀번호를 입력해야 표시됩니다.'],
        ['개요 숫자의 증서 보기', '개요 표에서 금액이나 건수를 누르면 그 숫자에 해당하는 증서만 증서 목록에 보입니다. [개요로 돌아가기]를 누르면 보던 기간의 개요로 돌아가고, [전체 목록 보기]를 누르면 모든 증서가 보입니다.'],
        ['개요 인쇄', '개요 화면의 [🖨 인쇄]를 누르면 선택한 조회 기간의 개요가 A4 가로 한 장으로 출력됩니다.'],
        ['되돌리기 (Undo)', '상단 정보바의 [되돌리기]로 직전 작업(발행 · 사용 · 취소 등) 1단계를 즉시 복구합니다.'],
        ['오늘 처리한 발행 · 사용 되돌리기', '오늘 발행하거나 사용 처리한 증서의 번호를 누르면 상세 창에 [발행 되돌리기] 또는 [사용 처리 되돌리기]가 보입니다. 사유를 적고 [되돌리기]를 누르면 처리하기 전으로 돌아갑니다. 같은 작업으로 함께 처리한 증서도 한 번에 되돌릴 수 있습니다. 버튼이 보이지 않으면 관리자에게 수정을 요청하세요.']
      ] },
      misc: { steps: [
        ['정합성 점검', '차액 불일치 · 날짜 누락 등 회계 오류를 실시간으로 감지합니다. 오류 항목의 [수정]을 누르면 해당 증서 잠금이 풀려 즉시 고칠 수 있습니다.'],
        ['감사 로그 · 이력 관리', '모든 데이터 변경은 전후 스냅샷과 함께 감사 로그에 영구 기록됩니다. 수동 수정 시 변경 사유 입력이 필수이며, 부서 공용 로그인으로 운영됩니다.'],
        ['가져오기 / 내보내기', '엑셀 원장을 업로드하거나 현재 데이터를 내보냅니다. 업로드 중 오류가 있는 건은 \'검토 필요\'로 자동 분류됩니다.'],
        ['상품 가격표', '가져오기/내보내기 화면의 <b>상품 가격표</b>에서 상품과 판매가를 고치고 [가격표 저장]을 누르면, 모든 PC의 새 증서 발행 창에 바뀐 상품과 금액이 보입니다. 이미 발행한 증서의 금액은 그대로입니다.']
      ] }
    },
    en: {
      issue: { steps: [
        ['Certificate List → + New Certificate', 'Choose batch issue for a serial range (recommended) or issue one at a time.'],
        ['Batch: select type → enter starting certificate no. + quantity', 'The expected number range is shown live. Enter amount, issue date, payment method and remarks, then click [Generate].'],
        ['Auto-calculation · auto-suggest', 'Picking the issue date sets the expiry automatically by type (Service 1 year · Gift 5 years). Press <b>Tab</b> in the number field to auto-fill the next number after the last one used.'],
        ['Review the list → [Register All]', 'Check the rows in the list below and save.']
      ] },
      redeem: { steps: [
        ['Select certificates in the list → [Use]', 'Tick the checkboxes, then use the toolbar at the top.'],
        ['Normal use', 'Enter the use date: Outlet Posting (B) = Face value (A), Misc. income (C) = 0.'],
        ['Late use (after expiry)', 'An expired service certificate is split automatically into Revenue (B) 90% / Misc. income (C) 10%. <b>Revenue posting date</b> is required.'],
        ['Balance refund (cash voucher, 60%+ used)', 'Enter the amount used as Revenue (B) and the remaining balance as Refund (D) (Face value A = B + C + D).'],
        ['Enter remarks → [Apply to all]', 'Record an identifier such as the receipt or room number in Remarks (Bill No.).']
      ] },
      void: { steps: [
        ['Select ACTIVE certificates → [Void/Refund]', ''],
        ['Void unsold (Misprint)', 'For destroying misprinted certificates. No money moves, so the refund is 0.'],
        ['Refund after sale', 'Refund in full, or deduct a 10% penalty: pay 90% of face value as Refund (D) and book 10% as Misc. income (C) (check in the preview).'],
        ['Select refund date → [Apply to all]', '']
      ] },
      expiry: { steps: [
        ['Go to the Expiry Queue menu', 'The FORECAST table shows year-to-date write-offs, pending items and upcoming expiries.'],
        ['Process selected or process all', 'Write off specific items with [Recognize Selected], or close every pending item to 100% Misc. income (C) with [Bulk Year-End Recognition] (status = \'Misc income\').']
      ], note: 'Usually performed at quarter-end or year-end close.' },
      grace: { steps: [
        ['Applies to: written-off service certificates', 'Only for service certificates already closed to 100% misc. income, when a guest exceptionally asks to use one within 5 years of issue (statute of limitations).'],
        ['Select in the list (status = \'Misc income\') → [Grace Use]', 'Enter the guest\'s use date to complete.'],
        ['Accounting result', 'Of the original 100% Misc. income (C), 90% is reversed to Revenue (B) and only 10% stays as Misc. income (C). It is logged automatically in the misc. income ledger and the status changes to \'Grace Use\'.']
      ], note: '⚠ Gift certificates have no exception rule and cannot be reinstated. Service certificates more than 5 years past issue are also time-barred and cannot be reinstated.' },
      extend: { steps: [
        ['[Extend] from the Expiry Queue', 'Use when the validity must be extended before expiry for an unavoidable reason.'],
        ['Enter new expiry date (future) + Mate Approval #', 'Enter the manager approval number, then click [Extend].'],
        ['Result', 'The certificate is removed from the Expiry Queue and restored to ACTIVE.']
      ] },
      general: { steps: [
        ['Admin mode', 'General users see only Overview · Certificate List · User Guide, and in the Certificate List can only issue, use and void/refund. Other menus and features (unlock-edit, set field, grace use, delete, extend validity, etc.) appear after entering the password via [🔒 Admin mode] at the bottom of the sidebar.'],
        ['See the certificates behind a figure', 'Click an amount or a count in the Overview table to see only the certificates in that figure. [Back to Overview] returns to the period you were viewing; [Show full list] shows every certificate.'],
        ['Print overview', 'Click [🖨 Print] on the Overview to print the selected period on one A4 landscape page.'],
        ['Undo', 'The [Undo] button in the top bar instantly reverts the last action (issue, redeem, void, etc.), one step.'],
        ['Undo today\'s issue or use', 'Click the number of a certificate issued or used today: its detail shows [Undo issue] or [Undo use]. Enter a reason and press [Undo] to put it back as it was. The other certificates of the same action can be undone with it. If the button is not there, ask an admin to correct it.']
      ] },
      misc: { steps: [
        ['Integrity Check', 'Detects accounting errors such as amount mismatches or missing dates in real time. Click [Edit] on an error to unlock that certificate and fix it right away.'],
        ['Audit log · history', 'Every data change is permanently recorded in the audit log with before/after snapshots. Manual edits require a reason. The app runs on a shared department login.'],
        ['Import / Export', 'Upload an Excel ledger or export the current data. Rows with errors during upload are flagged as \'Needs Review\' automatically.'],
        ['Product price list', 'Edit products and selling prices under <b>Product Price List</b> on the Import / Export screen and click [Save price list]: the new-issue form on every PC then shows the changed products and amounts. Certificates already issued keep their amount.']
      ] }
    }
  };

  // adminOnly sections get a small "관리자" badge in the title and are rendered only in admin mode.
  function topic(cls, title, section, adminOnly) {
    if (adminOnly) title += ' <span class="guide-admin-badge">🔒 ' + t('guide.adminBadge') + '</span>';
    var stepsHtml = section.steps.map(function (s) {
      return '<li><div class="gt">' + s[0] + '</div><div class="gd">' + s[1] + '</div></li>';
    }).join('');
    return '<div class="panel">'
      + '<h3><span class="guide-tag ' + cls + '"></span>' + title + '</h3>'
      + '<ol class="gsteps ' + cls + '">' + stepsHtml + '</ol>'
      + (section.note ? '<div class="gnote">' + section.note + '</div>' : '')
      + '</div>';
  }

  function render(container) {
    var c = CONTENT[CertApp.i18n.getLang()] || CONTENT.ko;
    var html = '<div class="view-guide">';
    html += '<div class="panel muted">' + t('guide.intro') + '</div>';
    html += topic('gt-issue', t('guide.issue.title'), c.issue);
    html += topic('gt-redeem', t('guide.redeem.title'), c.redeem);
    html += topic('gt-void', t('guide.void.title'), c.void);
    html += topic('gt-misc', t('guide.general.title'), c.general);
    // Admin-only flows: shown only in admin mode, so general users never read about menus and
    // buttons they cannot see (see access.js).
    if (CertApp.access.isAdmin()) {
      html += topic('gt-expiry', t('guide.expiry.title'), c.expiry, true);
      html += topic('gt-grace', t('guide.grace.title'), c.grace, true);
      html += topic('gt-extend', t('guide.extend.title'), c.extend, true);
      html += topic('gt-misc', t('guide.misc.title'), c.misc, true);
    }
    html += '</div>';
    container.innerHTML = html;
  }

  // onDataChanged does nothing (see router.dataChanged): the guide shows no ledger data, and
  // rebuilding it would jump the reader back to the top.
  return { render: render, onDataChanged: function () {} };
})();
