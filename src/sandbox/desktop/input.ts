import { buttons, keysyms, type RfbClient } from "rfb2";

const keys = {
  ...keysyms,
  Enter: keysyms.Return,
  Backspace: keysyms.BackSpace,
  Control: keysyms.ControlLeft,
  Ctrl: keysyms.ControlLeft,
  Alt: keysyms.AltLeft,
  Shift: keysyms.ShiftLeft,
  Meta: keysyms.SuperLeft,
};

function keycode(key: string) {
  if (Object.hasOwn(keys, key)) return keys[key as keyof typeof keys];
  if (/^[ -~]$/.test(key)) return key.charCodeAt(0);
  throw new RangeError("Unsupported desktop key");
}

export function input(
  screen: RfbClient,
  signal: AbortSignal,
  checkLease: () => void,
) {
  let pending = false;
  async function send(action: () => void) {
    checkLease();
    if (pending) throw new Error("Await the previous desktop action first");
    pending = true;
    try {
      action();
      // Confirm the server processed preceding input without fetching a full frame.
      const update = screen.nextUpdate();
      screen.requestUpdate(false, 0, 0, 1, 1);
      await update;
    } finally {
      pending = false;
    }
  }

  function pointer(x: number, y: number, mask: number) {
    return send(() => {
      if (
        !Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 ||
        y < 0 ||
        x >= screen.width ||
        y >= screen.height
      )
        throw new RangeError("Pointer outside desktop");
      if (mask) screen.pointerEvent(x, y, mask);
      screen.pointerEvent(x, y, 0);
    });
  }

  return {
    signal,
    mouse: {
      move: (x: number, y: number) => pointer(x, y, 0),
      async click(x: number, y: number, button: "left" | "right" = "left") {
        if (button !== "left" && button !== "right")
          throw new RangeError("Unsupported mouse button");
        await pointer(x, y, buttons[button]);
      },
      async scroll(x: number, y: number, direction: "up" | "down") {
        if (direction !== "up" && direction !== "down")
          throw new RangeError("Unsupported scroll direction");
        await pointer(
          x,
          y,
          direction === "up" ? buttons.wheelUp : buttons.wheelDown,
        );
      },
    },
    keyboard: {
      press: (key: string, ...chord: string[]) =>
        send(() => {
          const codes = [key, ...chord].map(keycode);
          const held: number[] = [];
          try {
            for (const code of codes) {
              screen.keyEvent(code, true);
              held.push(code);
            }
          } finally {
            for (const code of held.reverse()) screen.keyEvent(code, false);
          }
        }),
    },
  };
}
