import{$ as e,A as t,B as n,C as r,D as i,E as a,F as o,G as s,H as c,I as l,J as u,K as d,L as ee,M as f,N as p,O as m,P as te,Q as ne,R as re,S as ie,T as ae,U as oe,V as se,W as h,X as g,Y as ce,Z as _,_ as v,a as le,b as ue,c as de,et as y,g as b,h as fe,i as pe,j as x,k as S,l as me,m as he,n as ge,o as _e,p as ve,q as C,r as ye,s as w,t as T,tt as E,u as D,v as be,w as O,x as xe,y as Se,z as k}from"./vir-site-header.element-98VQ7nA-.js";var A=`onDomCreated`,j=o(class extends l{element;constructor(e){super(e),f(e,A)}update(e,[t]){f(e,A);let n=e.element;return n!==this.element&&(window.requestAnimationFrame(()=>t(n)),this.element=n),this.render(t)}render(e){}}),M=`onIntersect`,Ce=o(class extends te{element;options;intersectionObserver;callback;constructor(e){super(e),f(e,M)}fireCallback(e,t){ce.isLengthAtLeast(e,1),this.callback?.({element:g.isDefined(this.element),allEntries:e,observer:t,entry:e[0]})}update(e,[t,n]){f(e,M),this.callback=n;let r=!1,i=t,a=this.options;this.intersectionObserver&&a&&_.entriesEqual(i,a)||(this.options=t,this.intersectionObserver?.disconnect(),this.intersectionObserver=new IntersectionObserver((e,t)=>this.fireCallback(e,t),t),r=!0);let o=e.element;return o!==this.element&&(this.element=o,r=!0),r&&this.intersectionObserver.observe(o),this.render(t,n)}render(e,t){}disconnected(){this.intersectionObserver?.disconnect()}reconnected(){this.element&&this.intersectionObserver&&this.intersectionObserver.observe(this.element)}});function we(e){return p`
        color: ${e.foreground.value};
        background-color: ${e.background.value};
    `}var N={Thin:100,ExtraLight:200,Light:300,Normal:400,Medium:500,SemiBold:600,Bold:700,ExtraBold:800,Heavy:900};n(N,e=>e),Object.fromEntries(Object.entries(N).map(([e,t])=>[t,e]));var P;(function(e){e.SmallBodyText=`small-body`,e.BodyText=`body`,e.NonBodyText=`non-body`,e.Header=`header`,e.Placeholder=`placeholder`,e.Decoration=`decoration`,e.Invisible=`invisible`})(P||={}),P.SmallBodyText,P.BodyText,P.NonBodyText,P.Header,P.Placeholder,P.Decoration,P.Invisible,P.SmallBodyText,P.BodyText,P.NonBodyText,P.Header,P.Placeholder,P.Decoration,P.Invisible;var F=[{min:90,name:P.SmallBodyText,description:`Perfect for all sizes of text, even small body text.`,apcaName:`small body text only`,apcaDescription:`Preferred level for fluent text and columns of body text with a font no smaller than 18px/weight 300 or 14px/weight 400 (normal), or non-body text with a font no smaller than 12px. Also a recommended minimum for extremely thin fonts with a minimum of 24px at weight 200. Lc 90 is a suggested maximum for very large and bold fonts (greater than 36px bold), and large areas of color.`},{min:75,name:P.BodyText,description:`Good for regular body text and anything larger.`,apcaName:`body text okay`,apcaDescription:`The minimum level for columns of body text with a font no smaller than 24px/300 weight, 18px/400, 16px/500 and 14px/700. This level may be used with non-body text with a font no smaller than 15px/400. Also, Lc 75 should be considered a minimum for larger for any larger text where readability is important.`},{min:60,name:P.NonBodyText,description:`Good for legible non-body text and anything larger.`,apcaName:`fluent text only`,apcaDescription:`The minimum level recommended for content text that is not body, column, or block text. In other words, text you want people to read. The minimums: no smaller than 48px/200, 36px/300, 24px normal weight (400), 21px/500, 18px/600, 16px/700 (bold). These values based on the reference font Helvetica. To use these sizes as body text, add Lc 15 to the minimum contrast.`},{min:45,name:P.Header,description:`Okay for large or headline text.`,apcaName:`large & sub-fluent text`,apcaDescription:`The minimum for larger, heavier text (36px normal weight or 24px bold) such as headlines, and large text that should be fluently readable but is not body text. This is also the minimum for pictograms with fine details, or smaller outline icons, , no less than 4px in its smallest dimension.`},{min:30,name:P.Placeholder,description:`Okay for disabled or placeholder text, copyright lines, icons, or non-text elements.`,apcaName:`spot & non text only`,apcaDescription:`The absolute minimum for any text not listed above, which means non-content text considered as "spot readable". This includes placeholder text and disabled element text, and some non-content like a copyright bug. This is also the minimum for large/solid semantic & understandable non-text elements such as "mostly solid" icons or pictograms, no less than 10px in its smallest dimension.`},{min:15,name:P.Decoration,description:`Only okay for decorations like graphics, borders, dividers, etc. Do not use for any text.`,apcaName:`no text usage`,apcaDescription:`The absolute minimum for any non-text that needs to be discernible and differentiable, but does not apply to semantic non-text such as icons, and is no less than 15px in its smallest dimension. This may include dividers, and in some cases large buttons or thick focus visible outlines, but does not include fine details which have a higher minimum. Designers should treat anything below this level as invisible, as it will not be visible for many users. This minimum level should be avoided for any items important to the use, understanding, or interaction of the site.`},{min:0,name:P.Invisible,description:`Effectively invisible for users.`,apcaName:`invisible`,apcaDescription:`This should be treated as invisible.`}];s(F,e=>({key:e.min,value:e})),s(F,e=>({key:e.name,value:e}));var I=p`
    position-area: block-start span-all;
    top: auto;
    bottom: auto;
    left: max(0px, 2 * anchor(center) - 100%);
    right: max(0px, 2 * anchor(center) - 100%);
    align-self: normal;
    justify-self: unsafe center;
`,L=p`
    position-area: block-start span-inline-end;
    inset: auto;
    align-self: normal;
    justify-self: unsafe start;
`,R=p`
    position-area: block-start span-inline-start;
    inset: auto;
    align-self: normal;
    justify-self: unsafe end;
`,z=p`
    position-area: block-start span-all;
    inset: auto;
    align-self: normal;
    justify-self: anchor-center;
`,B=O()({tagName:`vira-tooltip`,hostClasses:{"vira-tooltip-allow-mouse-interaction"({inputs:e}){return!!e.allowMouseInteraction}},styles({hostClasses:e}){return p`
            ${ae({fallbacks:[{name:`vira-tooltip-above-left-aligned`,styles:L},{name:`vira-tooltip-above-right-aligned`,styles:R},{name:`vira-tooltip-below-centered`,styles:I,flipBlock:!0},{name:`vira-tooltip-below-left-aligned`,styles:L,flipBlock:!0},{name:`vira-tooltip-below-right-aligned`,styles:R,flipBlock:!0},{name:`vira-tooltip-above-shifted`,styles:z},{name:`vira-tooltip-below-shifted`,styles:z,flipBlock:!0}]})}

            :host {
                anchor-name: --vira-tooltip;
                ${we(i.colors[`vira-grey-behind-bg-highest-contrast`])};
                ${I}
                margin-bottom: 7px;
                padding: 4px 8px;
                border-radius: 6px;
                box-sizing: border-box;
                width: max-content;
                /*
                Not 100%, which is the width of the current position-area. A tooltip limited to that
                width shrinks to fit it rather than overflowing onto the next fallback.
            */
                max-width: min(300px, 100vw);
                font-size: ${a[`vira-form-small-text-size`].value};
                overflow-wrap: break-word;
                pointer-events: none;
            }

            ${e[`vira-tooltip-allow-mouse-interaction`].selector} {
                pointer-events: auto;
                user-select: text;
            }

            /*
            Separate popovers rather than children or pseudo-elements of the tooltip, because those can't
            use anchor() to reach the anchor element from inside the tooltip's top-layer box.
        */
            .caret {
                /*
                position-anchor is set explicitly because its initial value differs between browsers.
            */
                position-anchor: auto;
                position: fixed;
                inset: auto;
                margin: 0;
                padding: 0;
                border: none;
                height: auto;
                width: 10px;
                left: calc(anchor(center) - 5px);
                background-color: ${i.colors[`vira-grey-behind-bg-highest-contrast`].background.value};
                pointer-events: none;
            }

            /*
            Each caret spans the gap between the tooltip and the anchor on its own side, so the caret
            on the side without the tooltip gets a negative height, which renders as nothing. This
            follows the tooltip's position-try-fallbacks choice without knowing which one won.
        */
            .caret-down {
                top: anchor(--vira-tooltip bottom);
                bottom: calc(anchor(top) + 2px);
                clip-path: polygon(0 0, 100% 0, 50% 100%);
            }

            .caret-up {
                bottom: anchor(--vira-tooltip top);
                top: calc(anchor(bottom) + 2px);
                clip-path: polygon(50% 0, 100% 100%, 0 100%);
            }
        `},init({host:e}){d(e,`toggle`,()=>{e.matches(`:popover-open`)&&e.shadowRoot.querySelectorAll(`.caret`).forEach(t=>{t instanceof HTMLElement&&!t.matches(`:popover-open`)&&t.showPopover({source:e.instanceInputs.anchor})})})},render(){return S`
            <slot></slot>
            <div class="caret caret-down" popover="manual"></div>
            <div class="caret caret-up" popover="manual"></div>
        `}}),Te=`tooltip`,Ee=o(class extends te{content;allowMouseInteraction=!1;tooltipElement;popoverManager=new ie;constructor(e){super(e),f(e,Te)}update(e,[t,n]){f(e,Te);let i=g.instanceOf(e.element,HTMLElement);return this.content=t,this.allowMouseInteraction=!!n?.allowMouseInteraction,this.tooltipElement&&(this.tooltipElement.assignInputs({anchor:i,allowMouseInteraction:this.allowMouseInteraction}),re(t,this.tooltipElement)),this.popoverManager.update(i,{trigger:n?.trigger??r.Hover,delay:n?.delay,timeout:n?.timeout,closeOnAnchorLeave:!this.allowMouseInteraction,getPopover:()=>this.createTooltipElement(i)}),this.render(t,n)}createTooltipElement(e){this.tooltipElement?.remove();let t=g.instanceOf(document.createElement(B.tagName),B);return this.tooltipElement=t,d(t,`toggle`,()=>{t.matches(`:popover-open`)||(t.remove(),this.tooltipElement===t&&(this.tooltipElement=void 0))}),this.tooltipElement.assignInputs({anchor:e,allowMouseInteraction:this.allowMouseInteraction}),this.tooltipElement.popover=`manual`,this.tooltipElement.role=`tooltip`,this.tooltipElement.slot=e.slot,re(this.content,this.tooltipElement),e.after(this.tooltipElement),this.tooltipElement}render(e,t){}disconnected(){this.popoverManager.close()}reconnected(){this.popoverManager.applyForcedState()}}),De=`
<svg
  class="lucide lucide-pause"
  xmlns="http://www.w3.org/2000/svg"
  width="24"
  height="24"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <rect x="14" y="3" width="5" height="18" rx="1" />
  <rect x="5" y="3" width="5" height="18" rx="1" />
</svg>
`,Oe=`
<svg
  class="lucide lucide-play"
  xmlns="http://www.w3.org/2000/svg"
  width="24"
  height="24"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
</svg>
`,ke=[`highest-contrast`,`lowest-contrast`,...e(P).sort((e,t)=>Number(t.includes(`-`))-Number(e.includes(`-`)))],Ae=E(u(Object.keys(i.colors),e=>e.split(`-`)[1],(e,t)=>e!=="default"&&t.split(`-`).length>2)).filter(_.isTruthy),V=s(Ae,e=>({key:e,value:e}),{useRequired:!0}),je=y(i.colors),H=c(V,e=>{let t=E(u(je,t=>ke.reduce((e,t)=>se({value:e,suffix:`-${t}`}),oe({value:t,prefix:`vira-${e}-`})),(t,n)=>n.startsWith(`vira-${e}-`)));return s(t,t=>({key:t,value:s(ke,n=>{let r=`vira-${e}-${t}-${n}`;if(_.hasKey(i.colors,r))return{key:n,value:i.colors[r]}})}))}),U;(function(e){e.Info=`info`,e.Plain=`plain`,e.Neutral=`neutral`,e.Muted=`muted`,e.Danger=`danger`,e.Warning=`warning`,e.Positive=`positive`,e.Brand=`brand`,e.Special=`special`,e.Custom=`custom`})(U||={}),U.Info,U.Plain,U.Neutral,U.Muted,U.Danger,U.Warning,U.Positive,U.Brand,U.Special;var W={[U.Info]:V.blue,[U.Danger]:V.red,[U.Warning]:V.yellow,[U.Positive]:V.green,[U.Brand]:V.brand,[U.Special]:V.purple},Me=C(V).filter(e=>!_.hasValue(C(W),e)),G;(function(e){e.Large=`large`,e.Medium=`medium`,e.Small=`small`,e.None=`none`})(G||={});var Ne=[G.Small,G.Medium,G.Large],K;(function(e){e.Standard=`standard`,e.Subtle=`subtle`,e.None=`none`})(K||={});var Pe=[K.Standard,K.Subtle],Fe={[G.Large]:36,[G.Medium]:28,[G.Small]:20},q={value:p`transparent`};function J(e){let t=H[e][`behind-bg`],n=H[e].foreground,r=H[e][`on-self`];return{[K.Standard]:{idle:{backgroundColor:t[P.NonBodyText].background,textColor:t[P.NonBodyText].foreground,borderColor:t[P.BodyText].background},hover:{backgroundColor:t[P.Header].background,textColor:t[P.Header].foreground,borderColor:t[P.BodyText].background},active:{backgroundColor:t[P.BodyText].background,textColor:t[P.BodyText].foreground,borderColor:t[P.BodyText].background}},[K.Subtle]:{idle:{backgroundColor:q,textColor:n[P.NonBodyText].foreground,borderColor:q},hover:{backgroundColor:r[P.BodyText].background,textColor:r[P.BodyText].foreground,borderColor:r[P.BodyText].foreground},active:{backgroundColor:r[P.NonBodyText].background,textColor:r[P.NonBodyText].foreground,borderColor:r[P.NonBodyText].foreground}}}}var Ie={[K.Standard]:{idle:{backgroundColor:i.colors[m].foreground,textColor:i.colors[m].background,borderColor:i.colors[m].foreground},hover:{backgroundColor:i.colors[`vira-grey-behind-bg-non-body`].background,textColor:i.colors[`vira-grey-behind-bg-non-body`].foreground,borderColor:i.colors[m].foreground},active:{backgroundColor:i.colors[`vira-grey-behind-bg-body`].background,textColor:i.colors[`vira-grey-behind-bg-body`].foreground,borderColor:i.colors[m].foreground}},[K.Subtle]:{idle:{backgroundColor:q,textColor:i.colors[m].foreground,borderColor:q},hover:{backgroundColor:i.colors[`vira-grey-on-self-body`].background,textColor:i.colors[`vira-grey-on-self-body`].foreground,borderColor:i.colors[`vira-grey-on-self-body`].foreground},active:{backgroundColor:i.colors[`vira-grey-on-self-non-body`].background,textColor:i.colors[`vira-grey-on-self-non-body`].foreground,borderColor:i.colors[`vira-grey-on-self-non-body`].foreground}}},Le={[K.Standard]:{idle:{backgroundColor:i.colors[m].background,textColor:i.colors[m].foreground,borderColor:a[`vira-form-border-color`]},hover:{backgroundColor:i.colors[`vira-grey-behind-fg-small-body`].background,textColor:i.colors[`vira-grey-behind-fg-small-body`].foreground,borderColor:a[`vira-form-border-color`]},active:{backgroundColor:i.colors[`vira-grey-behind-fg-body`].background,textColor:i.colors[`vira-grey-behind-fg-body`].foreground,borderColor:a[`vira-form-border-color`]}},[K.Subtle]:J(V.grey)[K.Subtle]},Re={[K.Standard]:{idle:{backgroundColor:i.colors[`vira-grey-behind-fg-small-body`].background,textColor:i.colors[`vira-grey-behind-fg-small-body`].foreground,borderColor:i.colors[`vira-grey-behind-fg-small-body`].background},hover:{backgroundColor:i.colors[`vira-grey-behind-fg-body`].background,textColor:i.colors[`vira-grey-behind-fg-body`].foreground,borderColor:i.colors[`vira-grey-behind-fg-body`].background},active:{backgroundColor:i.colors[`vira-grey-behind-fg-non-body`].background,textColor:i.colors[`vira-grey-behind-fg-non-body`].foreground,borderColor:i.colors[`vira-grey-behind-fg-non-body`].background}},[K.Subtle]:J(V.grey)[K.Subtle]},ze=O()({tagName:`vira-button`,hostClasses:{"vira-button-size-large"({inputs:e}){return e.buttonSize===G.Large},"vira-button-size-medium"({inputs:e}){return!e.buttonSize||e.buttonSize===G.Medium},"vira-button-size-small"({inputs:e}){return e.buttonSize===G.Small},"vira-button-emphasis-standard"({inputs:e}){return!e.buttonEmphasis||e.buttonEmphasis===K.Standard},"vira-button-emphasis-subtle"({inputs:e}){return e.buttonEmphasis===K.Subtle},...s(y(W),e=>{let t=W[e];return{key:`vira-button-color-${t}`,value({inputs:n}){return n.color===e||n.color===t}}},{useRequired:!0}),"vira-button-color-plain"({inputs:e}){return!e.color||e.color===U.Plain},"vira-button-color-neutral"({inputs:e}){return e.color===U.Neutral},"vira-button-color-muted"({inputs:e}){return e.color===U.Muted},...s(Me,e=>({key:`vira-button-color-${e}`,value({inputs:t}){return t.color===e}}),{useRequired:!0}),"vira-button-disabled"({inputs:e}){return!!e.isDisabled},"vira-button-icon-only"({inputs:e}){return!e.text&&(!!e.icon||!!e.rightSideIcon)},"vira-button-truncate-on-overflow"({inputs:e}){return!!e.truncateOnOverflow}},cssVars:{"vira-button-text-color":`transparent`,"vira-button-background-color":`transparent`,"vira-button-border-color":`transparent`,"vira-button-hover-text-color":`transparent`,"vira-button-hover-background-color":`transparent`,"vira-button-hover-border-color":`transparent`,"vira-button-active-text-color":`transparent`,"vira-button-active-background-color":`transparent`,"vira-button-active-border-color":`transparent`,"vira-button-disabled-text-color":i.colors[`vira-disabled`].foreground.value,"vira-button-disabled-background-color":i.colors[`vira-disabled`].background.value,"vira-button-disabled-border-color":i.colors[`vira-disabled`].background.value,"vira-button-border-width":`1px`,"vira-button-border-radius":a[`vira-form-radius`].value},styles({hostClasses:e,cssVars:t}){function n({variantSelector:e,emphasisSelector:n,colors:r}){return p`
                ${e}${n} {
                    ${t[`vira-button-background-color`].name}: ${r.idle.backgroundColor.value};
                    ${t[`vira-button-text-color`].name}: ${r.idle.textColor.value};
                    ${t[`vira-button-border-color`].name}: ${r.idle.borderColor.value};

                    ${t[`vira-button-hover-background-color`].name}: ${r.hover.backgroundColor.value};
                    ${t[`vira-button-hover-text-color`].name}: ${r.hover.textColor.value};
                    ${t[`vira-button-hover-border-color`].name}: ${r.hover.borderColor.value};

                    ${t[`vira-button-active-background-color`].name}: ${r.active.backgroundColor.value};
                    ${t[`vira-button-active-text-color`].name}: ${r.active.textColor.value};
                    ${t[`vira-button-active-border-color`].name}: ${r.active.borderColor.value};
                }
            `}function r(){let t=Pe.flatMap(t=>{let r=e[`vira-button-emphasis-${t}`].selector,i=y(W).map(i=>{let a=W[i],o=J(a)[t];return n({variantSelector:e[`vira-button-color-${a}`].selector,emphasisSelector:r,colors:o})}),a=n({variantSelector:e[`vira-button-color-plain`].selector,emphasisSelector:r,colors:Ie[t]}),o=n({variantSelector:e[`vira-button-color-neutral`].selector,emphasisSelector:r,colors:Le[t]}),s=n({variantSelector:e[`vira-button-color-muted`].selector,emphasisSelector:r,colors:Re[t]}),c=Me.map(i=>{let a=J(i)[t];return n({variantSelector:e[`vira-button-color-${i}`].selector,emphasisSelector:r,colors:a})});return[...i,a,o,s,...c]});return k(t.join(`
`))}function o(){let t=Ne.map(t=>p`
                    ${e[`vira-button-size-${t}`].selector} {
                        font-size: ${a[`vira-form-${t}-text-size`].value};

                        button {
                            min-block-size: ${Fe[t]}px;
                            padding-block: 2px;
                            padding-inline: ${a[`vira-form-${t}-text-size`].value};
                        }

                        &${e[`vira-button-icon-only`].selector} {
                            min-inline-size: ${Fe[t]}px;
                        }
                    }
                `);return k(t.join(`
`))}return p`
            :host {
                cursor: pointer;
                display: inline-flex;
                position: relative;
                vertical-align: middle;
                align-items: center;
                box-sizing: border-box;
                ${be};
                ${a[`vira-form-focus-outline-color`].name}: ${a[`vira-form-accent-primary-hover-color`].value}
            }

            ${o()}
            ${r()}

            button {
                ${xe};
                flex-shrink: 0;
                position: relative;
                cursor: pointer;

                width: 100%;
                height: 100%;

                border-width: ${t[`vira-button-border-width`].value};
                border-style: solid;
                border-color: ${t[`vira-button-border-color`].value};

                box-sizing: border-box;
                display: inline-flex;
                justify-content: safe center;
                align-items: center;

                border-radius: ${t[`vira-button-border-radius`].value};

                background-color: ${t[`vira-button-background-color`].value};
                color: ${t[`vira-button-text-color`].value};

                ${Se({elementBorderSize:t[`vira-button-border-width`]})}
            }

            :host(:hover) button,
            & button:hover {
                background-color: ${t[`vira-button-hover-background-color`].value};
                color: ${t[`vira-button-hover-text-color`].value};
                border-color: ${t[`vira-button-hover-border-color`].value};
            }

            :host(:active) button,
            & button:active {
                background-color: ${t[`vira-button-active-background-color`].value};
                color: ${t[`vira-button-active-text-color`].value};
                border-color: ${t[`vira-button-active-border-color`].value};
            }

            .empty-text {
                width: 0;
                overflow: hidden;
            }

            .text-template {
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                word-break: keep-all;
                overflow-wrap: normal;
            }

            ${e[`vira-button-truncate-on-overflow`].selector} .text-template {
                white-space: nowrap;
            }

            button ${v} + .text-template,
            button .text-template + ${v} {
                margin-left: 8px;
            }

            ${v} {
                flex-shrink: 0;
                height: 0;
                display: flex;
                align-items: center;
            }

            ${e[`vira-button-disabled`].selector} {
                cursor: not-allowed;

                & button {
                    pointer-events: none;
                    color: ${t[`vira-button-disabled-text-color`].value};
                    background-color: ${t[`vira-button-disabled-background-color`].value};
                    border-color: ${t[`vira-button-disabled-border-color`].value};
                }

                &${e[`vira-button-emphasis-subtle`].selector} button {
                    color: ${i.colors[`vira-disabled`].foreground.value};
                    background-color: transparent;
                    border-color: transparent;
                }
            }

            ${e[`vira-button-icon-only`].selector} {
                button {
                    padding: 0;
                }
            }
        `},render({inputs:e}){let t=e.text?S`
                  <span class="text-template">${e.text}</span>
              `:S`
                  <span class="empty-text">&nbsp;</span>
              `,n=[e.icon?S`
                      <${v.assign({icon:e.icon})}></${v}>
                  `:ee,t,e.rightSideIcon?S`
                      <${v.assign({icon:e.rightSideIcon})}></${v}>
                  `:ee];return S`
            <button ?disabled=${e.isDisabled}><slot>${n}</slot></button>
        `}}),Be=ue({name:`Pause`,svg:De}),Ve=ue({name:`Play`,svg:Oe}),He={idle:{buttonLabel:`Copy`,statusMessage:``},copied:{buttonLabel:`Copied`,statusMessage:`Install command copied.`},selected:{buttonLabel:`Copy`,statusMessage:`Command selected. Use your keyboard to copy.`}},Ue=`npx agent-storm@latest`,We=D()({tagName:`vir-install-command`,state(){return{copyState:`idle`,codeElement:void 0,resetTimeoutId:void 0}},styles:p`
        :host {
            display: block;
        }

        .command {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 14px;
            background: ${w.terminal};
            color: #f3fbfd;
            border-radius: 6px;
            padding: 16px 17px 16px 24px;
        }

        code {
            font-family: ${de.mono};
            font-size: clamp(0.95rem, 1.4vw, 1.22rem);
        }

        button {
            font: inherit;
            cursor: pointer;
            padding: 6px 12px;
            border: 1px solid #71909d;
            background: none;
            color: ${w.sky};
            border-radius: 4px;

            &:focus-visible {
                outline: 3px solid ${w.focus};
                outline-offset: 4px;
            }
        }

        .status {
            position: absolute;
            clip-path: inset(50%);
            width: 1px;
            height: 1px;
            overflow: hidden;
        }

        @media (max-width: 650px) {
            .command {
                padding: 13px;
            }
        }
    `,cleanup({state:e}){clearTimeout(e.resetTimeoutId)},render({state:e,updateState:t}){async function n(){clearTimeout(e.resetTimeoutId);try{await navigator.clipboard.writeText(Ue),t({copyState:`copied`,resetTimeoutId:setTimeout(()=>{t({copyState:`idle`})},ne({seconds:1.8},{milliseconds:!0}).milliseconds)})}catch{globalThis.getSelection()?.selectAllChildren(g.isDefined(e.codeElement)),t({copyState:`selected`,resetTimeoutId:void 0})}}return S`
            <div class="command">
                <code
                    ${j(e=>{t({codeElement:g.instanceOf(e,HTMLElement)})})}
                >
                    ${Ue}
                </code>
                <button
                    type="button"
                    ${x(`click`,async()=>{await n()})}
                >
                    ${He[e.copyState].buttonLabel}
                </button>
            </div>
            <span class="status" role="status">
                ${He[e.copyState].statusMessage}
            </span>
        `}}),Ge=function(e){return e.Workspace=`workspace`,e.Changes=`changes`,e.Compose=`compose`,e}(Ge||{}),Y={workspace:{fileName:`screenshots/workspace.webp`,title:`Switch projects`,summary:`Pick a named thread from the repo sidebar. Its conversation and worktree branch come back into view.`,caption:`Build / Project threads`,alt:`The Build sidebar groups four example threads across three repositories. The selected conversation shows its worktree branch.`},changes:{fileName:`screenshots/changes.png`,title:`Inspect a change`,summary:`Expand a file edit in the conversation to see exactly which lines the agent added and removed.`,caption:`Build / Inline file changes`,alt:`An expanded change to forecast.ts shows removed lines in red and new wind thresholds in green.`},compose:{fileName:`screenshots/compose.png`,title:`Start a thread`,summary:`Choose a repository, set the model and permissions, and give the agent its next task.`,caption:`Build / New thread`,alt:`The forecast-api new-thread composer contains an unsent example prompt, with model and permission controls below.`}},Ke=D()({tagName:`vir-product-tour`,state(){return{selectedView:`workspace`,viewerDialog:void 0}},styles:p`
        :host {
            display: grid;
            grid-template-columns: minmax(210px, 0.58fr) minmax(0, 1.42fr);
            gap: clamp(25px, 5vw, 80px);
            align-items: start;
        }

        button {
            font: inherit;
            color: inherit;
            cursor: pointer;

            &:focus-visible {
                outline: 3px solid ${w.focus};
                outline-offset: 4px;
            }
        }

        a {
            color: inherit;
            text-underline-offset: 0.23em;

            &:focus-visible {
                outline: 3px solid ${w.focus};
                outline-offset: 4px;
            }
        }

        .steps {
            display: grid;
        }

        .step {
            appearance: none;
            position: relative;
            display: grid;
            gap: 6px;
            border: 0;
            border-top: 1px solid ${w.line};
            padding: 19px 10px 19px 24px;
            background: none;
            text-align: left;

            &:last-child {
                border-bottom: 1px solid ${w.line};
            }

            &:hover {
                background: #edf2f2;
            }

            &[aria-pressed='true'] {
                background: #e5eff0;

                &::before {
                    content: '';
                    position: absolute;
                    top: 0;
                    bottom: 0;
                    left: 0;
                    width: 4px;
                    background: ${w.teal};
                }
            }

            & b {
                font-size: 1.24rem;
                letter-spacing: -0.025em;
            }

            & span {
                color: #48616a;
            }
        }

        figure {
            margin: 0;
            min-width: 0;
        }

        .zoom {
            display: block;
            border: 0;
            padding: 0;
            background: none;
            width: 100%;
            cursor: zoom-in;
        }

        figure img {
            display: block;
            width: 100%;
            height: auto;
            box-sizing: border-box;
            border: 1px solid #273e4a;
            border-radius: 5px;
        }

        figcaption {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            margin-top: 10px;
            color: ${w.mutedText};
            font-size: 0.875rem;
        }

        dialog {
            width: min(1720px, 96vw);
            max-width: 96vw;
            max-height: 96dvh;
            box-sizing: border-box;
            border: 0;
            border-radius: 6px;
            padding: 12px;
            overflow: auto;
            background: ${w.terminal};
            color: white;

            &::backdrop {
                background: #071521e6;
            }

            & form {
                display: flex;
                justify-content: flex-end;
                margin: 0 0 8px;
            }

            & button {
                border: 1px solid #98adb8;
                border-radius: 4px;
                padding: 4px 12px;
                background: transparent;
                color: white;
            }

            & img {
                display: block;
                width: 100%;
                height: auto;
            }
        }

        @media (max-width: 850px) {
            :host {
                grid-template-columns: 0.68fr 1.32fr;
                gap: 25px;
            }
        }

        @media (max-width: 650px) {
            :host {
                grid-template-columns: 1fr;
                gap: 16px;
            }

            .steps {
                grid-template-columns: repeat(3, 1fr);
            }

            .step {
                display: block;
                border: 0;
                border-bottom: 1px solid ${w.line};
                padding: 10px 5px;
                text-align: center;

                &:last-child {
                    border-bottom: 1px solid ${w.line};
                }

                &[aria-pressed='true']::before {
                    top: auto;
                    right: 0;
                    width: auto;
                    height: 3px;
                }

                & b {
                    font-size: 0.9rem;
                }

                & span {
                    display: none;
                }
            }
        }
    `,render({state:t,updateState:n}){let r=Y[t.selectedView],i=ve(r.fileName);return S`
            <div class="steps" role="group" aria-label="Choose a screenshot">
                ${e(Ge).map(e=>S`
                        <button
                            class="step"
                            type="button"
                            aria-controls="screen"
                            aria-pressed=${e===t.selectedView}
                            ${x(`click`,()=>{n({selectedView:e})})}
                        >
                            <b>${Y[e].title}</b>
                            <span>${Y[e].summary}</span>
                        </button>
                    `)}
            </div>
            <figure id="screen">
                <button
                    class="zoom"
                    type="button"
                    aria-label=${`Enlarge screenshot: ${r.title}`}
                    ${x(`click`,()=>{t.viewerDialog?.showModal()})}
                >
                    <img
                        width="1695"
                        height="975"
                        src=${i}
                        alt=${r.alt}
                    />
                </button>
                <figcaption>
                    <span aria-live="polite">${r.caption}</span>
                    <a href=${i}>Full size</a>
                </figcaption>
            </figure>
            <dialog
                aria-label="Full-size product screenshot"
                ${j(e=>{n({viewerDialog:g.instanceOf(e,HTMLDialogElement)})})}
                ${x(`click`,e=>{e.target===e.currentTarget&&t.viewerDialog?.close()})}
            >
                <form method="dialog">
                    <button autofocus>Close</button>
                </form>
                <img src=${i} alt=${r.alt} />
            </dialog>
        `}}),qe={[b.Light]:{sky:_e.stormSky[b.Light],grid:`rgba(16,45,65,.12)`,eyeTint:`255,255,255`,eyeOpacity:.45,streakTints:{0:`31,79,112`,1:`43,192,220`,2:`12,101,120`}},[b.Dark]:{sky:_e.stormSky[b.Dark],grid:`rgba(214,236,242,.1)`,eyeTint:`214,236,242`,eyeOpacity:.12,streakTints:{0:`166,229,240`,1:`43,192,220`,2:`110,160,180`}}},X={width:1080,height:760},Je=90,Z={x:1.14,y:.82,tilt:.25},Ye=8,Q=.25,Xe=h(5,e=>e),Ze=[{points:[[4,34],[22,2],[30,22],[62,14],[42,32],[26,30]],color:`#2BC0DC`},{points:[[60,30],[42,62],[34,42],[2,50],[22,32],[38,34]],color:`#1F4F70`}];function Qe(e){let t={value:e};return()=>(t.value=Math.imul(1664525,t.value)+0x3c6ef35f>>>0,t.value/4294967296)}function $e(e){let t=44+Math.sqrt(e())*665,n=e()*2*Math.PI,r=Math.sin(n*4-t*.019+Math.sin(n*2)*.9),i=.5+.48*Math.sin(t*.09+2.6*r+Math.sin(t*.028-n*2));if(e()>i*.84+.1)return;let a=Math.max(0,Math.min(1,(t-50)/75))*Math.min(1,(720-t)/180),o=e(),s=(.2+e()*.78)*a,c=.65+e()*1.9;return{radius:t,angle:n,length:(3+e()*26)*(1.3-7e-4*t),tintIndex:o<.46?0:o<.78?1:2,opacity:Math.round(s*Ye)/Ye,lineWidth:Math.round(c/Q)*Q}}function et(){let e=Qe(61007),t=h(18e3,()=>$e(e)).filter(e=>_.isDefined(e)&&e.opacity>0),n=Object.groupBy(t,e=>`${e.tintIndex}|${e.opacity}|${e.lineWidth}`);return{...X,centerX:X.width*.53,centerY:X.height*.5,batches:C(n).filter(_.isDefined).map(e=>{let{tintIndex:t,opacity:n,lineWidth:r}=g.isLengthAtLeast(e,1)[0];return{tintIndex:t,opacity:n,lineWidth:r,streaks:e}})}}function tt({context:e,field:t,streak:n,rotation:r}){Xe.forEach(i=>{let a=n.angle+r+i*.25*n.length/n.radius,o=n.radius+i*.25*n.length*.22,s=o*(1+.1*Math.sin(a*2+o*.008)+.045*Math.sin(a*3-o*.011)),c=t.centerX+Z.x*s*Math.cos(a),l=t.centerY+Z.y*s*Math.sin(a)-Z.tilt*(c-t.centerX);i?e.lineTo(c,l):e.moveTo(c,l)})}function nt({context:e,field:t,palette:n}){e.strokeStyle=n.grid,e.lineWidth=1,e.beginPath(),h(Math.ceil(t.width/64),e=>e*64).forEach(n=>{h(Math.ceil(t.height/64),e=>e*64).forEach(t=>{e.moveTo(n-3,t),e.lineTo(n+3,t),e.moveTo(n,t-3),e.lineTo(n,t+3)})}),e.stroke()}function rt({context:e,field:t,palette:n}){e.save(),e.transform(Z.x,-Z.tilt*Z.x,0,Z.y,t.centerX,t.centerY);let r=e.createRadialGradient(0,0,0,0,0,Je);r.addColorStop(.45,`rgba(${n.eyeTint},${n.eyeOpacity})`),r.addColorStop(.75,`rgba(${n.eyeTint},${n.eyeOpacity*.35})`),r.addColorStop(1,`rgba(${n.eyeTint},0)`),e.fillStyle=r,e.fillRect(-90,-90,180,180),e.restore()}function it(e,t){e.save(),e.translate(t.centerX-36,t.centerY-36),e.scale(1.125,1.125),Ze.forEach(t=>{e.beginPath(),t.points.forEach(([t,n],r)=>{r?e.lineTo(t,n):e.moveTo(t,n)}),e.closePath(),e.fillStyle=t.color,e.fill()}),e.restore()}function at({context:e,field:t,rotation:n,palette:r}){let i=Math.max(e.canvas.width/t.width,e.canvas.height/t.height);e.setTransform(i,0,0,i,(e.canvas.width-t.width*i)/2,(e.canvas.height-t.height*i)/2),e.fillStyle=r.sky,e.fillRect(0,0,t.width,t.height),nt({context:e,field:t,palette:r}),e.lineCap=`round`,t.batches.forEach(i=>{e.strokeStyle=`rgba(${r.streakTints[i.tintIndex]},${i.opacity})`,e.lineWidth=i.lineWidth,e.beginPath(),i.streaks.forEach(r=>{tt({context:e,field:t,streak:r,rotation:n})}),e.stroke()}),rt({context:e,field:t,palette:r}),it(e,t)}var ot={milliseconds:100},st=2,ct=class{context;themeClient;field=et();radiansPerMillisecond;removeThemeListener;rotation=0;isVisible=!0;isPaused=!1;lastFrameTime;frameRequestId;constructor({canvas:e,themeClient:t,revolutionDuration:n}){this.context=g.isDefined(e.getContext(`2d`)),this.themeClient=t,this.radiansPerMillisecond=-2*Math.PI/ne(n,{milliseconds:!0}).milliseconds,this.removeThemeListener=t.listen(fe,this.restart),this.restart()}resize({width:e,height:t}){let n=Math.min(globalThis.devicePixelRatio,st);this.context.canvas.width=Math.round(e*n),this.context.canvas.height=Math.round(t*n),this.draw()}setIsVisible(e){this.isVisible=e,this.restart()}setIsPaused(e){e!==this.isPaused&&(this.isPaused=e,this.restart())}destroy(){this.removeThemeListener(),this.cancelFrame()}restart=()=>{this.cancelFrame(),this.lastFrameTime=void 0,this.isVisible&&!this.isPaused?this.frameRequestId=requestAnimationFrame(this.renderFrame):this.draw()};cancelFrame(){this.frameRequestId!=null&&(cancelAnimationFrame(this.frameRequestId),this.frameRequestId=void 0)}draw(){at({context:this.context,field:this.field,rotation:this.rotation,palette:qe[this.themeClient.getAppliedTheme()]})}renderFrame=e=>{this.lastFrameTime!=null&&(this.rotation+=Math.min(e-this.lastFrameTime,ot.milliseconds)*this.radiansPerMillisecond),this.lastFrameTime=e,this.draw(),this.frameRequestId=requestAnimationFrame(this.renderFrame)}},$=D()({tagName:`vir-storm-art`,state(){return{stormAnimation:void 0}},styles:p`
        :host {
            display: block;
            position: relative;
            overflow: hidden;
        }

        canvas {
            display: block;
            width: 100%;
            height: 100%;
        }

        :host::after {
            content: '';
            position: absolute;
            inset: 0;
            background: linear-gradient(90deg, ${w.stormSky}, transparent 16%);
        }

        @media (max-width: 650px) {
            :host::after {
                background: linear-gradient(${w.stormSky}, transparent 20%);
            }
        }
    `,cleanup({state:e}){e.stormAnimation?.destroy()},render({state:e,inputs:n,updateState:r}){return e.stormAnimation?.setIsPaused(n.isPaused),S`
            <canvas
                ${j(e=>{r({stormAnimation:new ct({canvas:g.instanceOf(e,HTMLCanvasElement),themeClient:n.themeClient,revolutionDuration:{minutes:10}})})})}
                ${t(({contentRect:t})=>{e.stormAnimation?.resize({width:t.width,height:t.height})})}
                ${Ce({},({entry:t})=>{e.stormAnimation?.setIsVisible(t.isIntersecting)})}
            ></canvas>
        `}}),lt=[{title:`Shells for each thread`,description:`Open a terminal in the thread’s working directory to run tests or check Git status alongside the conversation.`},{title:`Permission controls`,description:`Choose supervised mode when you want to approve commands and edits as the agent works.`},{title:`Usage in view`,description:`Open Usage to inspect spending by model and track plan limits across your coding sessions.`},{title:`Bots on a schedule`,description:`List bots in a repo’s config to run routine scripts on a schedule and call an AI only when the work needs one.`},{title:`Review queues`,description:`See the pull requests waiting on your review and open each one in its own review tab.`},{title:`Diff tabs`,description:`Open a folder’s diff to read every uncommitted change before you commit or open a pull request.`}];D()({tagName:`vir-landing-page`,state(){return{themeClient:pe(),isStormPaused:!1}},styles:p`
        :host {
            display: flex;
            flex-direction: column;
            min-height: 100vh;
            color: ${w.ink};
            background: ${w.paper};
            font-family: ${de.body};
        }

        ${me}

        h1,
        h2 {
            ${le};
        }

        h2 {
            font-size: clamp(2.7rem, 4.3vw, 4.2rem);
        }

        h3,
        p {
            margin: 0;
        }

        .section {
            display: flex;
            justify-content: center;

            & > * {
                ${ye};
            }
        }

        .hero {
            position: relative;
            isolation: isolate;
            overflow: hidden;
            border-top: 1px solid ${w.line};
            background: ${w.stormSky};

            & ${$} {
                position: absolute;
                z-index: -1;
                inset: 0 0 0 42%;
                width: auto;
            }
        }

        .hero-content {
            display: flex;
            align-items: center;
            min-height: clamp(470px, 39vw, 590px);
        }

        .intro {
            width: 52%;
            padding: 60px 0 68px;

            & h1 {
                font-size: clamp(4.5rem, 7.65vw, 7.7rem);
            }

            & p {
                max-width: 478px;
                margin: 24px 0 32px;
                color: ${w.bodyText};
                font-size: clamp(1rem, 1.24vw, 1.2rem);
            }
        }

        .actions {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 24px;

            & a {
                font-weight: 650;
            }
        }

        .primary {
            padding: 12px 19px;
            border-radius: 5px;
            background: ${w.ink};
            color: ${w.paper};
            text-decoration: none;

            &:hover {
                background: ${w.teal};
                text-decoration: none;
            }
        }

        .secondary {
            text-underline-offset: 0.28em;
        }

        .install-content {
            display: grid;
            grid-template-columns: 1fr 1fr;
            align-items: center;
            gap: 9%;
            padding: 64px 0;

            & h2 {
                margin-bottom: 18px;
            }

            & p {
                max-width: 540px;
                color: ${w.bodyText};
            }

            & .more {
                margin-top: 12px;
                color: ${w.mutedText};
                font-size: 0.875rem;
            }
        }

        .storm-controls {
            display: flex;
            justify-content: flex-end;
            padding-top: 6px;
        }

        .visually-hidden {
            position: absolute;
            width: 1px;
            height: 1px;
            overflow: hidden;
            clip-path: inset(50%);
            white-space: nowrap;
        }

        .install {
            border-bottom: 1px solid ${w.line};
        }

        .tour-content {
            padding: 64px 0 52px;

            & h2 {
                margin-bottom: 32px;
            }
        }

        .disclosure {
            margin-top: 21px;
            color: ${w.mutedText};
            font-size: 0.875rem;
        }

        .highlights {
            border-block: 1px solid ${w.line};
            background: ${w.paperShade};
        }

        .highlights-content {
            display: grid;
            grid-template-columns: 1.05fr repeat(3, 1fr);
            gap: 40px 4%;
            padding: 52px 0;

            & h2 {
                grid-row: span 2;
                font-size: 2.7rem;
            }

            & h3 {
                margin-bottom: 7px;
                font-size: 1.125rem;
                letter-spacing: -0.025em;
            }

            & p {
                color: ${w.bodyText};
            }
        }

        main {
            flex-grow: 1;
        }

        @media (max-width: 850px) {
            .hero ${$} {
                left: 47%;
            }

            .intro {
                width: 58%;
            }

            .install-content {
                gap: 5%;
            }

            .highlights-content {
                grid-template-columns: repeat(3, 1fr);
                gap: 24px;

                & h2 {
                    grid-column: 1 / -1;
                    grid-row: auto;
                }
            }
        }

        @media (max-width: 650px) {
            .hero ${$} {
                inset: auto 0 0 0;
                height: 230px;
            }

            .hero-content {
                align-items: start;
                min-height: 0;
            }

            .intro {
                width: 100%;
                padding: 40px 0 228px;

                & h1 {
                    font-size: clamp(3rem, 15vw, 5.8rem);
                }

                & p {
                    max-width: 440px;
                    margin: 18px 0 22px;
                }
            }

            .actions {
                gap: 19px;
            }

            .install-content,
            .highlights-content {
                grid-template-columns: 1fr;
            }

            .install-content {
                gap: 24px;
                padding: 43px 0;
            }

            .tour-content {
                padding: 39px 0;

                & h2 {
                    margin-bottom: 20px;
                    font-size: 2.7rem;
                }
            }

            .disclosure {
                font-size: 0.8rem;
            }

            .highlights-content {
                gap: 22px;
                padding: 32px 0;

                & h2 {
                    font-size: 2.65rem;
                }
            }
        }

        @media (max-width: 410px) {
            .actions {
                gap: 16px;
                font-size: 0.93rem;
            }

            .primary {
                padding: 11px 14px;
            }

            .intro {
                padding-bottom: 210px;
            }
        }

        @media (max-width: 370px) {
            .actions {
                gap: 12px;
            }
        }
    `,cleanup({state:e}){e.themeClient.destroy()},render({host:e,state:t,updateState:n}){function r({section:t,className:n,text:r}){return S`
                <a
                    class=${n}
                    href=${`#${t}`}
                    ${x(`click`,n=>{n.preventDefault(),g.isDefined(g.isDefined(e.shadowRoot).getElementById(t)).scrollIntoView()})}
                >
                    ${r}
                </a>
            `}let i=t.isStormPaused?`Play animation`:`Pause animation`,a=t.isStormPaused?Ve:Be;return S`
            <${T.assign({themeClient:t.themeClient})}></${T}>
            <main>
                <section class="section hero">
                    <${$.assign({themeClient:t.themeClient,isPaused:t.isStormPaused})}
                        aria-hidden="true"
                    ></${$}>
                    <div class="hero-content">
                        <div class="intro">
                            <h1>
                                Every repo.
                                <br />
                                One workspace.
                            </h1>
                            <p>
                                Keep your Claude and Codex threads, shells, and code changes
                                together as you move between projects. Agent Storm runs on your
                                machine and opens in your browser.
                            </p>
                            <div class="actions">
                                ${r({section:`install`,className:`primary`,text:`Get Agent Storm`})}
                                ${r({section:`tour`,className:`secondary`,text:`Explore the workspace`})}
                            </div>
                        </div>
                    </div>
                </section>
                <div class="section">
                    <div class="storm-controls">
                        <${ze.assign({icon:a,buttonSize:G.Small,buttonEmphasis:K.Subtle,color:U.Muted})}
                            ${Ee(i)}
                            ${x(`click`,()=>{n({isStormPaused:!t.isStormPaused})})}
                        >
                            <${v.assign({icon:a})}></${v}>
                            <span class="visually-hidden">${i}</span>
                        </${ze}>
                    </div>
                </div>
                <section class="section install" id=${`install`}>
                    <div class="install-content">
                        <div>
                            <h2>Run it locally.</h2>
                            <p>
                                With Node.js 22 or later installed, run this command in your
                                terminal. The first run installs Agent Storm under
                                <code>~/.agent-storm</code>
                                and keeps it up to date. Paste the sign-in secret it prints into
                                your browser.
                            </p>
                        </div>
                        <div>
                            <${We}></${We}>
                            <p class="more">
                                <a href=${he.readme}>Read the setup guide</a>
                            </p>
                        </div>
                    </div>
                </section>
                <section class="section" id=${`tour`}>
                    <div class="tour-content">
                        <h2>Inside the workspace</h2>
                        <${Ke}></${Ke}>
                        <p class="disclosure">
                            Captured in Agent Storm v0.10.0 with sample repositories and staged
                            conversations.
                        </p>
                    </div>
                </section>
                <section class="section highlights">
                    <div class="highlights-content">
                        <h2>At your fingertips</h2>
                        ${lt.map(e=>S`
                                <div>
                                    <h3>${e.title}</h3>
                                    <p>${e.description}</p>
                                </div>
                            `)}
                    </div>
                </section>
            </main>
            <${ge}></${ge}>
        `}});