import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pendingButton } from './pending-button.ts';

/** A click, as far as the button's handler looks at it. */
const click = () => ({
  cancelled: false,
  preventDefault() {
    this.cancelled = true;
  },
});

describe('a submit button while its action runs', () => {
  it('is not disabled, which would drop the keyboard focus', () => {
    const button = pendingButton({ pending: true, disabled: false });
    assert.equal(button.disabled, false);
    assert.equal(button['aria-disabled'], true);
  });

  it('cancels another press, which would send the form again', () => {
    const event = click();
    pendingButton({ pending: true, disabled: false }).onClick?.(event);
    assert.equal(event.cancelled, true);
  });

  it('is an ordinary button the rest of the time', () => {
    assert.deepEqual(pendingButton({ pending: false, disabled: false }), {
      disabled: false,
      'aria-disabled': undefined,
      onClick: undefined,
    });
  });

  it('stays really disabled when it has a reason to be', () => {
    const button = pendingButton({ pending: false, disabled: true });
    assert.equal(button.disabled, true);
  });
});
