/**
 * The attributes of a submit button while its Server Action runs.
 *
 * Not `disabled`: a browser takes the keyboard focus off a button that becomes
 * disabled, so someone who pressed it with Enter would be sent back to the top
 * of the page. `aria-disabled` says the same and keeps the focus, but it only
 * says it: cancelling the click is what stops a second send (pressing Enter in
 * a text box clicks the form's button too).
 */
export function pendingButton({
  pending,
  disabled,
}: {
  pending: boolean;
  disabled: boolean;
}) {
  return {
    disabled,
    'aria-disabled': pending || undefined,
    onClick: pending
      ? (event: { preventDefault: () => void }) => event.preventDefault()
      : undefined,
  };
}
