export type RelationshipChoice = 'payment_evidence' | 'series_membership' | 'possible_duplicate' | 'related' | 'supersedes' | '';

export const RELATIONSHIP_OPTIONS: Array<{ value: RelationshipChoice; label: string }> = [
  { value: 'payment_evidence', label: 'Payment receipt / evidence' },
  { value: 'series_membership', label: 'Add to recurring series' },
  { value: 'possible_duplicate', label: 'Possible duplicate' },
  { value: 'related', label: 'Related document' },
  { value: 'supersedes', label: 'Replacement / supersedes' },
];
