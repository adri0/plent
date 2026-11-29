// A first guess at a household's time zone from the activating person's phone number, by its
// country calling code (longest prefix wins). Countries spanning several zones get their most
// populous one. The activation message states the zone, and the household can change it, so a
// wrong guess costs one message. Unknown codes, and senders with no phone number (LID only),
// get UTC.

export const DEFAULT_TIME_ZONE = 'UTC';

const ZONES: Record<string, string> = {
  // North America (NANP: US, Canada and the Caribbean share +1)
  '1': 'America/New_York',
  // Europe
  '30': 'Europe/Athens',
  '31': 'Europe/Amsterdam',
  '32': 'Europe/Brussels',
  '33': 'Europe/Paris',
  '34': 'Europe/Madrid',
  '350': 'Europe/Gibraltar',
  '351': 'Europe/Lisbon',
  '352': 'Europe/Luxembourg',
  '353': 'Europe/Dublin',
  '354': 'Atlantic/Reykjavik',
  '355': 'Europe/Tirane',
  '356': 'Europe/Malta',
  '357': 'Asia/Nicosia',
  '358': 'Europe/Helsinki',
  '359': 'Europe/Sofia',
  '36': 'Europe/Budapest',
  '370': 'Europe/Vilnius',
  '371': 'Europe/Riga',
  '372': 'Europe/Tallinn',
  '373': 'Europe/Chisinau',
  '374': 'Asia/Yerevan',
  '375': 'Europe/Minsk',
  '376': 'Europe/Andorra',
  '377': 'Europe/Monaco',
  '378': 'Europe/San_Marino',
  '380': 'Europe/Kyiv',
  '381': 'Europe/Belgrade',
  '382': 'Europe/Podgorica',
  '383': 'Europe/Belgrade',
  '385': 'Europe/Zagreb',
  '386': 'Europe/Ljubljana',
  '387': 'Europe/Sarajevo',
  '389': 'Europe/Skopje',
  '39': 'Europe/Rome',
  '40': 'Europe/Bucharest',
  '41': 'Europe/Zurich',
  '420': 'Europe/Prague',
  '421': 'Europe/Bratislava',
  '423': 'Europe/Vaduz',
  '43': 'Europe/Vienna',
  '44': 'Europe/London',
  '45': 'Europe/Copenhagen',
  '46': 'Europe/Stockholm',
  '47': 'Europe/Oslo',
  '48': 'Europe/Warsaw',
  '49': 'Europe/Berlin',
  '7': 'Europe/Moscow',
  '90': 'Europe/Istanbul',
  '995': 'Asia/Tbilisi',
  // Latin America
  '51': 'America/Lima',
  '52': 'America/Mexico_City',
  '53': 'America/Havana',
  '54': 'America/Argentina/Buenos_Aires',
  '55': 'America/Sao_Paulo',
  '56': 'America/Santiago',
  '57': 'America/Bogota',
  '58': 'America/Caracas',
  '591': 'America/La_Paz',
  '593': 'America/Guayaquil',
  '595': 'America/Asuncion',
  '598': 'America/Montevideo',
  '506': 'America/Costa_Rica',
  '507': 'America/Panama',
  // Africa and the Middle East
  '20': 'Africa/Cairo',
  '212': 'Africa/Casablanca',
  '213': 'Africa/Algiers',
  '216': 'Africa/Tunis',
  '234': 'Africa/Lagos',
  '233': 'Africa/Accra',
  '254': 'Africa/Nairobi',
  '27': 'Africa/Johannesburg',
  '966': 'Asia/Riyadh',
  '971': 'Asia/Dubai',
  '972': 'Asia/Jerusalem',
  '974': 'Asia/Qatar',
  '98': 'Asia/Tehran',
  // Asia and Oceania
  '60': 'Asia/Kuala_Lumpur',
  '61': 'Australia/Sydney',
  '62': 'Asia/Jakarta',
  '63': 'Asia/Manila',
  '64': 'Pacific/Auckland',
  '65': 'Asia/Singapore',
  '66': 'Asia/Bangkok',
  '81': 'Asia/Tokyo',
  '82': 'Asia/Seoul',
  '84': 'Asia/Ho_Chi_Minh',
  '852': 'Asia/Hong_Kong',
  '86': 'Asia/Shanghai',
  '886': 'Asia/Taipei',
  '91': 'Asia/Kolkata',
  '92': 'Asia/Karachi',
  '880': 'Asia/Dhaka',
  '94': 'Asia/Colombo',
};

// '48600000001@s.whatsapp.net' or '+48 600 000 001' → 'Europe/Warsaw'.
export function timeZoneForPhone(phone: string | undefined): string {
  if (phone === undefined) return DEFAULT_TIME_ZONE;
  const digits = phone.split('@')[0]?.replace(/\D/g, '') ?? '';
  for (let length = Math.min(3, digits.length); length >= 1; length--) {
    const zone = ZONES[digits.slice(0, length)];
    if (zone !== undefined) return zone;
  }
  return DEFAULT_TIME_ZONE;
}

// For tests: every zone in the table is one Temporal knows.
export function knownZones(): string[] {
  return [...new Set(Object.values(ZONES))];
}
