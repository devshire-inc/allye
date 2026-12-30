import { afterEach, expect, it } from "vitest";

import { installFastComputedStyle } from "../fast-computed-style";

const original = installFastComputedStyle();
const read = (style: CSSStyleDeclaration) => Array.from({ length: style.length }, (_, i) => `${style[i]}: ${style.getPropertyValue(style[i])}`).sort();

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("answers like jsdom, also after the page changes", () => {
  document.head.innerHTML = "<style>.gone { display: none } .off { pointer-events: none }</style>";
  document.body.innerHTML = `
    <section style="visibility: hidden"><h1>a</h1><ul><li>b<ul><li hidden>c</li></ul></li></ul></section>
    <fieldset disabled><button>d</button><input type="hidden"><input type="checkbox"></fieldset>
    <p class="gone">e</p><a class="off" style="color: red" href="#x">f</a><details open><summary>g</summary></details><svg><path /></svg>`;
  const compare = () => document.querySelectorAll("*").forEach((element) => expect(read(getComputedStyle(element)), element.outerHTML).toEqual(read(original(element))));
  compare();
  document.querySelector("section")!.style.visibility = "";
  document.querySelector("fieldset")!.disabled = false;
  document.querySelector("li[hidden]")!.removeAttribute("hidden");
  document.querySelector("p")!.className = "";
  document.querySelector("button")!.focus();
  compare();
});
