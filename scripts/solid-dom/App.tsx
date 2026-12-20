import { createSignal } from 'solid-js';

function Label(p: { label: string }) {
  return <strong>{p.label}</strong>;
}

export function App() {
  const [value, update] = createSignal(1);
  let btn: HTMLButtonElement;
  const base = { title: 'original', 'data-name': 'spread' };
  const root = (
    <div>
      <button {...base} title={String(value())} ref={btn} onClick={() => update(x => x + 1)}>
        <Label label={'Hit ' + value()} />
      </button>
      <svg><title>Hello</title><foreignObject><div>body</div></foreignObject></svg>
    </div>
  );
  return { root, btn };
}
