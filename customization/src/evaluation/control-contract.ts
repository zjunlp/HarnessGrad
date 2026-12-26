// Private scratch data only. Neither the proposal nor the judge's text belongs
// here. Both the lookup and the result digest bind the exact sample and target.
export interface ControlScratch {
  pendingControls?: Record<string, Record<string, string>>
}
