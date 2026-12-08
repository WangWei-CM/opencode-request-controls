import { For } from "solid-js"

// Minimal DOM contract when the optional real request-metrics source is absent.
// OPENCODE_TEST_METRICS points the fixture at that plugin's actual Annotations.
export function Annotations(props: { anchor: HTMLElement; active: boolean; values: readonly { id: string }[]; multiplier: number; toolsExpanded: boolean }) {
  return <div class="rm-gutter-layer">
    <For each={props.active ? props.values : []}>{(value) =>
      <div class="rm-gutter-annotation"><div class="rm-gutter-badge" data-rm-message={value.id}>
        <div class="rm-gutter-cost">$0.03</div><div class="rm-gutter-columns">首字 1.2 s · 缓存 90%</div>
      </div></div>
    }</For>
  </div>
}
