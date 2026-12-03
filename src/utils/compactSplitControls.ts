/**
 * Compact assign-items controls. Fraction chips stay behind one expanded
 * single-item row. Quantity lines use a stepper and never those fractions.
 * Service is allocated by the ledger, so it never grows a Claim button.
 */

export type ItemControlModel = {
  kind: 'single' | 'units' | 'complimentary';
  showStepper: boolean;
  showSplitToggle: boolean;
  showFractionChoices: boolean;
  showClaimButton: boolean;
  fractionLabels: readonly string[];
};

const FRACTIONS = ['1/2', '1/3', '1/4'] as const;

export function itemControlModel(input: {
  splitMode: string;
  quantity: number;
  expanded: boolean;
}): ItemControlModel {
  if (input.splitMode === 'complimentary') {
    return {
      kind: 'complimentary',
      showStepper: false,
      showSplitToggle: false,
      showFractionChoices: false,
      showClaimButton: false,
      fractionLabels: [],
    };
  }
  const units = input.splitMode === 'units' || (input.splitMode !== 'single' && input.splitMode !== 'table_shared' && Math.trunc(input.quantity) > 1);
  if (units) {
    return {
      kind: 'units',
      showStepper: true,
      showSplitToggle: false,
      showFractionChoices: false,
      showClaimButton: false,
      fractionLabels: [],
    };
  }
  return {
    kind: 'single',
    showStepper: false,
    showSplitToggle: true,
    showFractionChoices: input.expanded,
    showClaimButton: false,
    fractionLabels: input.expanded ? FRACTIONS : [],
  };
}

/** At most one row is expanded. Tapping the open row collapses it. */
export function nextExpandedSplitItem(current: string | null, itemId: string): string | null {
  return current === itemId ? null : itemId;
}

export function serviceControlModel(servicePence: number, mode: 'proportional' | 'equal'): {
  visible: boolean;
  showClaimButton: boolean;
  showHeadcountStepper: boolean;
  subtitle: 'Proportional' | 'Equal';
} {
  const visible = Math.trunc(servicePence) > 0;
  const equal = mode === 'equal';
  return {
    visible,
    showClaimButton: false,
    showHeadcountStepper: visible && equal,
    subtitle: equal ? 'Equal' : 'Proportional',
  };
}
