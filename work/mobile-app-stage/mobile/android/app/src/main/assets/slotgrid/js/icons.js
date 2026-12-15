'use strict';
/* ==========================================================================
   《时隙协议 SLOTGRID》 原创终末地风格双层可动实心切角微标库
   - 风格：实心几何块面 + 锋利负形切缝 + 菱形/缺口环母题
   - 结构：.ic-base（静态底座）+ .ic-core（可动机械内芯，随交互做 45°/60°/90° 阻尼转位）
   - 版权红线：100% 原创矢量路径，零拷贝任何官方游戏图标
   ========================================================================== */
window.SLOTGRID_ICONS = (function () {
  const glyphs = {
    /* 品牌双菱中枢徽记 */
    logo:
      '<g class="ic-base"><path fill="currentColor" fill-rule="evenodd" d="M2 2h15l5 5v15H7l-5-5V2zm2.4 2.4v11.6l3.6 3.6h11.6V8L16 4.4H4.4z"/></g>' +
      '<g class="ic-core"><polygon fill="currentColor" points="12,5.5 18.5,12 12,18.5 5.5,12"/><polygon fill="var(--sg-cmd-bg,#131518)" points="12,9.2 14.8,12 12,14.8 9.2,12"/></g>',

    /* 01 行程 TRIP：缺口定位环底座 + 实心斜切航迹菱箭内芯 */
    trip:
      '<g class="ic-base"><path fill="currentColor" d="M4 3h8v2.2H6.2V12H4V3zm16 18h-8v-2.2h5.8V12H20v9z"/></g>' +
      '<g class="ic-core"><path fill="currentColor" d="M6.5 17.5L11.2 6.2l3.1 4.4 4.5 2.4-12.3 4.5zm4.8-7.4l-1.9 4.5 4.9-1.8-2.2-1.2-.8-1.5z"/></g>',

    /* 02 课表 SLOTS：非对称三格实心切角矩阵 + 可动右下时隙块 */
    slots:
      '<g class="ic-base"><path fill="currentColor" d="M3 3h11l2 2v5H3V3zm0 9h8v9H3v-9z"/><rect x="17.5" y="3" width="3.5" height="7" fill="currentColor" opacity="0.55"/></g>' +
      '<g class="ic-core"><path fill="currentColor" d="M13 12h8v6.5L18.5 21H13v-9z"/></g>',

    /* 03 规划 PLAN：三向断口母线底座 + 可旋 45° 实心菱形中枢 */
    plan:
      '<g class="ic-base"><path fill="currentColor" d="M3 4h5v2.2H5.2V9H3V4zm13 0h5v5h-2.2V6.2H16V4zM3 15h2.2v2.8H8V20H3v-5zm15.8 0H21v5h-5v-2.2h2.8V15z"/></g>' +
      '<g class="ic-core"><polygon fill="currentColor" points="12,5 19,12 12,19 5,12"/><rect x="10.4" y="10.4" width="3.2" height="3.2" fill="var(--sg-panel,#fff)"/></g>',

    /* 04 我的 SETUP：缺口精密刻度外环 + 切角中枢旋芯 */
    setup:
      '<g class="ic-core"><path fill="currentColor" d="M11 2h2v3.2h-2V2zm0 16.8h2V22h-2v-3.2zM2 11h3.2v2H2v-2zm16.8 0H22v2h-3.2v-2zM5.6 4.2l2.3 2.3-1.4 1.4-2.3-2.3 1.4-1.4zm11.9 11.9l2.3 2.3-1.4 1.4-2.3-2.3 1.4-1.4zm0-11.9l1.4 1.4-2.3 2.3-1.4-1.4 2.3-2.3z"/></g>' +
      '<g class="ic-base"><path fill="currentColor" fill-rule="evenodd" d="M7.5 7.5h7l2 2v7h-7l-2-2v-7zm2.4 2.4v4.2h4.2V9.9H9.9z"/></g>',

    /* 突发插单：实心切角菱徽 + 锐利负形闪电切缝 */
    bolt:
      '<g class="ic-core"><path fill="currentColor" fill-rule="evenodd" d="M12 1.8L22.2 12 12 22.2 1.8 12 12 1.8zm1.4 4.1l-5.6 7h3.7l-1 5.2 5.7-7.1h-3.7l.9-5.1z"/></g>',

    /* 取件凭据：截角集装箱实心块 + 负形条码槽 */
    box:
      '<g class="ic-base"><path fill="currentColor" fill-rule="evenodd" d="M3 4h14.5L21 7.5V20H6.5L3 16.5V4zm3 3v2.4h12V7H6zm0 4.5v5h2v-5H6zm3.3 0v5h1.2v-5H9.3zm2.6 0v5h2.2v-5h-2.2zm3.5 0v5h2.6v-5h-2.6z"/></g>',

    /* 位置航标：实心菱形信标 + 负形定位十字 */
    pin:
      '<g class="ic-base"><path fill="currentColor" fill-rule="evenodd" d="M12 2l7.5 7.5L12 22 4.5 9.5 12 2zm0 4.8L9.3 9.5 12 12.2l2.7-2.7L12 6.8z"/></g>',

    /* 时间刻度：缺口圆环 + 实心粗指针 */
    clock:
      '<g class="ic-base"><path fill="currentColor" d="M12 2.5A9.5 9.5 0 1 0 21.5 12h-2.4A7.1 7.1 0 1 1 12 4.9V2.5z"/></g>' +
      '<g class="ic-core"><path fill="currentColor" d="M11 6.5h2.2v5.4l3.8 2.2-1.1 1.9L11 13.2V6.5z"/></g>',

    /* 等轴测沙盘图标 */
    map:
      '<g class="ic-base"><polygon fill="currentColor" points="12,3 21.5,8 12,13 2.5,8"/><polygon fill="currentColor" opacity="0.58" points="2.5,10.5 11.2,15 11.2,21 2.5,16.5"/><polygon fill="currentColor" opacity="0.82" points="21.5,10.5 12.8,15 12.8,21 21.5,16.5"/></g>',

    /* 审计 DDL 硬锁扣（含可下压锁梁） */
    lock:
      '<g class="ic-core ic-shackle"><path fill="currentColor" d="M7.5 10V7.2A4.5 4.5 0 0 1 16.5 7.2V10h-2.3V7.2a2.2 2.2 0 1 0-4.4 0V10H7.5z"/></g>' +
      '<g class="ic-base"><path fill="currentColor" fill-rule="evenodd" d="M5 10h14v8.2L16.2 21H5V10zm6 3.5v4h2v-4h-2z"/></g>',

    /* 手风琴/折叠面板实心切角转向箭头（默认角尖向右 >，展开旋至 90deg 角尖朝下 v） */
    chev:
      '<g class="ic-chev-arm"><path fill="currentColor" d="M7.5 4.5h3.6L18.6 12l-7.5 7.5H7.5L15 12 7.5 4.5z"/><rect x="5" y="10.8" width="2.4" height="2.4" fill="currentColor" opacity="0.55"/></g>',

    /* 主按钮厚切角推进箭头 */
    arrow:
      '<g class="ic-core"><path fill="currentColor" d="M3 10.6h12.6l-4.2-4.2h3.4L21 12l-6.2 5.6h-3.4l4.2-4.2H3v-2.8z"/></g>',

    /* 日间太阳：切角核 + 四向准星光线 */
    sun:
      '<g class="ic-core"><polygon fill="currentColor" points="12,7 17,12 12,17 7,12"/></g>' +
      '<g class="ic-base"><path fill="currentColor" d="M11 2h2v3h-2V2zm0 17h2v3h-2v-3zM2 11h3v2H2v-2zm17 0h3v2h-3v-2z"/></g>',

    /* 夜间残月：几何切角月牙 + 定位星点 */
    moon:
      '<g class="ic-core"><path fill="currentColor" d="M14.8 3.6a8.6 8.6 0 1 0 5.6 14.2 6.8 6.8 0 0 1-5.6-14.2z"/></g>' +
      '<g class="ic-base"><polygon fill="currentColor" points="18.2,5 19.6,6.4 18.2,7.8 16.8,6.4"/></g>',

    /* 全屏展开四角准星 */
    expand:
      '<g class="ic-core"><path fill="currentColor" d="M3 3h6.5v2.3H5.3v4.2H3V3zm11.5 0H21v6.5h-2.3V5.3h-4.2V3zM3 14.5h2.3v4.2h4.2V21H3v-6.5zm15.7 0H21V21h-6.5v-2.3h4.2v-4.2z"/></g>',

    /* 核验对勾 */
    check:
      '<g class="ic-core"><path fill="currentColor" d="M3.5 12.2l2.1-2.1 4.1 4.1 8.7-8.7 2.1 2.1L9.7 18.4l-6.2-6.2z"/></g>',

    /* 声音/机械微音效 */
    sound:
      '<g class="ic-base"><path fill="currentColor" d="M3 9h4.5l5.5-4.5v15L7.5 15H3V9z"/></g>' +
      '<g class="ic-core"><path fill="currentColor" d="M15.5 8.5h2.2v7h-2.2v-7zm3.6-2.5h2.2v12h-2.2V6z"/></g>',

    /* 高危警戒菱标 */
    alert:
      '<g class="ic-core"><path fill="currentColor" fill-rule="evenodd" d="M12 2L22 12 12 22 2 12 12 2zm-1.1 5.2v6h2.2v-6h-2.2zm0 7.6V17h2.2v-2.2h-2.2z"/></g>',

    /* 重播/通电同步 */
    sync:
      '<g class="ic-core"><path fill="currentColor" d="M12 3a9 9 0 0 1 8.5 6h-2.6A6.5 6.5 0 0 0 6.5 7.4L9 10H3V4l2.2 2.2A9 9 0 0 1 12 3zm0 18a9 9 0 0 1-8.5-6h2.6a6.5 6.5 0 0 0 11.4 1.6L15 14h6v6l-2.2-2.2A9 9 0 0 1 12 21z"/></g>',
  };

  function icon(name, size = 17, cls = '') {
    const body = glyphs[name] || glyphs.chev;
    return (
      '<svg class="icon icon-' +
      name +
      (cls ? ' ' + cls : '') +
      '" aria-hidden="true" width="' +
      size +
      '" height="' +
      size +
      '" viewBox="0 0 24 24">' +
      body +
      '</svg>'
    );
  }

  return { icon, glyphs };
})();
