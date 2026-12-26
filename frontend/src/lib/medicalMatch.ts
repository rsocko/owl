export interface MedicalMatchBreakdown {
  date?: number | null;
  provider?: number | null;
  patient?: number | null;
  amount?: number | null;
  procedures?: number | null;
}

export function medicalMatchFactors(breakdown?: MedicalMatchBreakdown | null) {
  const round = (value?: number | null) => typeof value === 'number' ? Math.round(value) : null;
  return [
    { key: 'date', label: 'Date of service', weight: '30%', pct: round(breakdown?.date) },
    { key: 'provider', label: 'Provider', weight: '25%', pct: round(breakdown?.provider) },
    { key: 'patient', label: 'Patient', weight: '20%', pct: round(breakdown?.patient) },
    { key: 'amount', label: 'Amount', weight: '15%', pct: round(breakdown?.amount) },
    { key: 'procedures', label: 'Procedures', weight: '10%', pct: round(breakdown?.procedures) },
  ];
}
