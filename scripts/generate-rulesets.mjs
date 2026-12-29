#!/usr/bin/env node
/**
 * Generates the reviewed Commander ruleset files in rulesets/.
 *
 * Data provenance:
 * - Bracket rules, Game Changers list (59 cards, five categories), Sol Ring
 *   exception, and extra-turn heuristic: "Commander Brackets Beta Update –
 *   December 14, 2026" (magic.wizards.com), confirmed against the Commander
 *   format page ("Sol Ring is not a Game Changer").
 * - Bans (Griselbrand and Sylvan Primordial unbanned; nothing else changed):
 *   "Commander Banned and Restricted Announcement – December 14, 2026".
 * - Oracle IDs: Scryfall public search API (exact-name queries), 2026-12-17.
 *   Scryfall's `game_changer_category` field independently confirmed the
 *   category partition (17 disruption / 15 tutor / 11 advantage / 12 fastmana
 *   / 4 combo).
 * - The pre-update snapshot reflects the state as of the February 9, 2026
 *   bracket update (Biorhythm removed then; the October 2025 removals are
 *   already absent).
 *
 * Rerun this script after a future ruleset update, then review the diff by
 * hand before flipping `status` to `reviewed` (see ADR-0004).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(repoRoot, 'rulesets');

// name -> oracle id (Scryfall, 2026-12-17)
const ORACLE_IDS = {
  // Game Changers — Disruption (17)
  'Aura Shards': '8d03d050-391c-4311-8c42-4ee632d40fdc',
  'Braids, Cabal Minion': 'd85aa59b-c6aa-4b2f-885c-59d6e5e6e8b9',
  'Cyclonic Rift': 'd75b9c82-1b49-4c3e-a1b5-aeef57d6644b',
  'Drannith Magistrate': 'aadd10d0-6dd0-4bdc-8d93-ff08e29a5863',
  Farewell: '4eb813fd-2d5a-4b02-8193-662681ef4e7d',
  'Fierce Guardianship': 'd09c9cba-fdd2-479b-ad5d-d05181c3e3f9',
  'Force of Will': '956381ba-6d37-4a8a-846c-bad79222dbee',
  'Glacial Chasm': '73e7a2ad-d11c-4867-b97d-f971809da778',
  'Grand Arbiter Augustin IV': '1f8d4d5f-e82f-45f3-823e-1bb6b536eb18',
  Humility: 'ed7bdb3e-5c51-4547-9266-76a791e0b2b0',
  'Narset, Parter of Veils': 'ab26fbe2-e808-48b9-8d0d-3fbb6c3d554f',
  'Notion Thief': 'f8dab16e-1d50-443e-9431-8b6f1cf61c9c',
  'Opposition Agent': '1f438b8f-fe23-4f3b-ab2e-f6c33676c462',
  'Orcish Bowmasters': 'ea5103f5-27e0-4eb1-902c-7f34652d6bf3',
  "Teferi's Protection": '0d4ecdb1-ec90-497f-a7a4-1c68092b8757',
  'Tergrid, God of Fright': '8485cfaa-1dbf-432b-b5d0-92a6aa6a329b',
  'The Tabernacle at Pendrell Vale': '69b409b3-fa16-4c79-8b46-215a7036ed46',
  // Game Changers — Tutors (15)
  'Crop Rotation': '28b46183-c62f-47b1-9fee-3ba148202cab',
  'Demonic Consultation': '9a1412db-45ad-46ea-8f12-a85d203113d8',
  'Demonic Tutor': '82004860-e589-4e38-8d61-8c0210e4ea39',
  'Enlightened Tutor': 'c5229c17-b7be-4b05-b683-f2277edc4849',
  Entomb: '299fc083-0834-4064-8344-f895aff68867',
  Gamble: 'a54f0869-94c8-42af-9080-166efb9486a4',
  'Gifts Ungiven': '58aec411-167d-4709-8560-793eaaed62c5',
  'Imperial Seal': '16cd0b90-f70c-4efa-b252-8de8784ef9a3',
  Intuition: '3c9faba7-f2d3-4978-be94-020dc8003dc0',
  'Mystical Tutor': 'fb81f95c-70f8-4eb7-8d15-15d0ae23ec03',
  'Natural Order': '8c1fe337-375a-4add-93b6-0ac39ed72b4f',
  'Survival of the Fittest': '119d719d-e965-45b4-9bc9-ac03211b10c2',
  'Tainted Pact': '1a85ba2b-ae10-4917-954a-7709b75a9740',
  'Vampiric Tutor': 'ededbdae-d9dc-4206-9335-d7158f2d7700',
  'Worldly Tutor': 'e8863518-0bfa-49c3-8c6e-6c9116a81051',
  // Game Changers — Resource Advantage (11)
  "Bolas's Citadel": '2bd111bb-ce02-414c-b5b7-e0e037d8d96b',
  'Field of the Dead': 'aa959340-c869-4caa-92c7-572bd8d23eef',
  Griselbrand: 'f759d112-76db-4091-a22b-b9f19ab6fa5f',
  "Jeska's Will": '0fd114c4-092b-4e28-b0dc-ef529f3bc73e',
  'Mana Drain': '74d3277a-38e5-4732-afed-084a56148f20',
  Necropotence: '94a844d2-0574-45a7-b347-e0e329767c42',
  'Rhystic Study': '53236dd7-845a-444c-96d5-f41ed7325d8f',
  'Seedborn Muse': '463865bc-087e-477b-9e86-84e77f1ad931',
  'Smothering Tithe': '153376c9-dffd-458c-8ce3-a4c8269bc4e9',
  'Sylvan Primordial': '52b88034-bf0f-4d29-b776-40ce421f1107',
  'The One Ring': '3aa83ed2-f48b-4ce6-a614-2c54ddf50538',
  // Game Changers — Permanent Fast Mana (12)
  'Ancient Tomb': '23467047-6dba-4498-b783-1ebc4f74b8c2',
  'Chrome Mox': 'ec3d4466-547c-4e02-b1b5-a156ec4637e9',
  "Gaea's Cradle": '7c427c3d-ecd8-45ef-bebd-8f10f4a311db',
  'Gemstone Caverns': 'c0adbddc-b070-4c5f-afe0-0474c72a9251',
  'Grim Monolith': '229d6627-1292-4ae1-8849-b0f956fa6540',
  "Lion's Eye Diamond": 'ee6099b0-fb1f-42f1-b862-7708c6e36d05',
  'Mana Vault': '736892cb-a34b-4bb9-b56c-e26e3db207a2',
  "Mishra's Workshop": 'ba284fe6-bb29-455c-8321-9714a0cdc05e',
  'Mox Amber': '7a43bd27-fdd8-41f0-9bc4-92568f3408f1',
  'Mox Diamond': 'f3c5978a-70fa-431f-933b-b954bd0db0ea',
  'Mox Opal': 'de2440de-e948-4811-903c-0bbe376ff64d',
  "Serra's Sanctum": '34187c71-6033-4058-aadc-2bc266f762be',
  // Game Changers — Combo Pieces (4)
  'Ad Nauseam': '981b0e21-e5e6-4a1e-bfde-679d56623f7f',
  'Displacer Kitten': '09ef446c-a13d-49d9-a94c-cd5f5a2d440b',
  "Thassa's Oracle": '1de1b591-a73f-4974-b507-8c63e07a0868',
  'Underworld Breach': '27e0948b-9916-473b-8d8c-a51bdfbc7457',
  // Removed from the Game Changers list on December 14, 2026
  Biorhythm: '447de961-106c-4189-83ce-ca63d487e1cd',
  'Coalition Victory': 'e9e25800-9ee7-40c9-b22d-611c7281c125',
  'Consecrated Sphinx': '311a449d-dc74-46e6-9a47-6a597931f736',
  'Panoptic Mirror': '505cb78d-b292-4d16-b3f2-110164b4cc93',
  // Commander ban list (2026-12-17 snapshot)
  'Ancestral Recall': '550c74d4-1fcb-406a-b02a-639a760a4380',
  Balance: '17fa98cd-ed8f-483f-9525-7e989a82ebb2',
  'Black Lotus': '5089ec1a-f881-4d55-af14-5d996171203b',
  Channel: 'd1b815d1-2848-40d4-a555-66822d1becbc',
  'Chaos Orb': 'edb455f4-8dc9-4b7c-b25c-cb51b7dfbb41',
  'Dockside Extortionist': '697bcfe1-ecbf-42a1-bfc7-0766d48ca56b',
  'Emrakul, the Aeons Torn': '900ca697-ad38-4b2b-bc74-2ff7eb6ea951',
  'Erayo, Soratami Ascendant': 'd83bb32d-f409-421a-9d93-bd7ea3240b47',
  'Falling Star': 'f5ca7b13-8003-4361-b827-7095c89f2750',
  Fastbond: 'e27193b7-1a47-4555-865d-b1fd4c6d597f',
  Flash: '3e057471-e415-4105-9064-8236a0a5047d',
  'Golos, Tireless Pilgrim': 'efe9c3e0-7315-408e-9903-9d25a681039b',
  Hullbreacher: '2f533667-e29b-4bec-897a-e7a9eee08314',
  'Iona, Shield of Emeria': '5e816472-561d-43d1-ad28-80a829e2a91a',
  'Jeweled Lotus': '23216e59-f147-4bb7-a698-12777c2f8584',
  Karakas: '59119143-c0fa-49dd-adf0-e2fd3029c48b',
  'Leovold, Emissary of Trest': 'd5d91377-fd66-4dbe-a092-07f2ea379ca7',
  'Library of Alexandria': '2111588d-9af5-4a33-989e-b074d83f0463',
  'Limited Resources': '5b287dcc-f853-4df1-8ddf-5b8b2adc2873',
  'Mana Crypt': '2c63e4e1-89d2-4bc6-a232-94e75c4b1c8a',
  'Mox Emerald': '376ee366-e082-402f-b4db-6592fcfcacd2',
  'Mox Jet': '0677f49e-f8bf-4349-af52-2ccde9287c2e',
  'Mox Pearl': '824597b8-c89a-47ec-8526-7efc6e24ef0e',
  'Mox Ruby': 'ed85fa82-e4fa-434b-92a8-36b6075708d1',
  'Mox Sapphire': 'd5ed1233-df87-4b90-8918-13922ec95249',
  'Nadu, Winged Wisdom': '0ff11a61-6fe3-4c70-aba8-417023a5e54e',
  'Paradox Engine': 'd38937a6-ab1c-4de8-a278-d81a6ce0d921',
  'Primeval Titan': 'ae83ef2c-960f-4c5b-97cc-52465c687c18',
  'Prophet of Kruphix': '372351fd-58f7-4cb8-8644-5fbc94ccb145',
  'Recurring Nightmare': 'a6708b11-1bcd-4208-a967-fe91f2e3313c',
  'Rofellos, Llanowar Emissary': '3015882b-4897-4d2c-8e33-6731c85a0d03',
  Shahrazad: 'fc04f621-338b-4d4c-bf57-5e5a00d990f0',
  'Sundering Titan': 'd17d071d-dbee-4d65-8435-137f35cd89ca',
  'Time Vault': '99d4d99d-cf56-45aa-aa39-a250695612f2',
  'Time Walk': 'd0209d3f-3f7e-4fd5-bce5-10bce6f29c86',
  Tinker: '254878f0-be90-4653-a395-0c41258fceaf',
  'Tolarian Academy': 'dba4fd31-8931-42dd-bd86-45479c2abf74',
  'Trade Secrets': '50885640-cdf1-4c62-b3bc-f37db6ab38b5',
  Upheaval: '7cafc972-a6f5-4cac-a3d3-8a3ae36ffb1e',
  "Yawgmoth's Bargain": 'f7f76f39-a0de-4bda-86b6-0f291892fcec',
  'Lutri, the Spellchaser': '158a6225-a246-4fd6-aa57-0df8067b4383',
  // Play-pattern and quantity-exception seeds
  'Time Warp': 'dbd6a94b-62ff-4a10-9d52-bdd90b26e425',
  Armageddon: 'c9ed8b01-959a-47d6-891e-0abbdccf6e4f',
  'Ravages of War': '265236d1-d96c-4424-835e-a0fe91c41170',
  Jokulhaups: '7bdfe368-353c-4f8d-851f-05b7ea9f905d',
  Obliterate: '47496941-8007-45a0-a981-76c683cbddc1',
  'Decree of Annihilation': '6679b462-3c90-418c-8727-acd1a61d988b',
  Devastation: '052838cb-dcf0-46f5-82b1-c3ed863b42b7',
  'Winter Orb': '1dcbd583-3388-4b34-a7cd-131648aa6abd',
  'Static Orb': '0004ebd0-dfd6-4276-b4a6-de0003e94237',
  'Relentless Rats': '104ea189-14cd-420f-afdc-57b0f827ab8e',
  'Rat Colony': 'ec77d23b-0165-450d-9aae-73b755163753',
  'Shadowborn Apostle': '595a15f0-77f3-4544-8acc-10630e12cc14',
  'Persistent Petitioners': '0e488c6c-aae2-450f-b969-7bb5a1b37a66',
  "Dragon's Approach": '47e191f7-6314-4875-b5ee-57e5daf089c4',
  'Seven Dwarves': '526ca4a9-3f50-4f7a-8169-2bda95792401',
  'Kiki-Jiki, Mirror Breaker': 'a34b7416-cfe3-4a1e-a8c1-a3056b747519',
  'Deceiver Exarch': '3c939ea6-68b7-4965-b1d3-af1d3dc79778',
  'Sol Ring': '6ad8011d-3471-4369-9d68-b264cc027487',
};

const GC_DECEMBER = [
  // [name, category] — category is Scryfall's `game_changer_category`
  // (fastmana/disruption/tutor/advantage/combo), verified 2026-12-17.
  ['Aura Shards', 'disruption'],
  ['Braids, Cabal Minion', 'disruption'],
  ['Cyclonic Rift', 'disruption'],
  ['Drannith Magistrate', 'disruption'],
  ['Farewell', 'disruption'],
  ['Fierce Guardianship', 'disruption'],
  ['Force of Will', 'disruption'],
  ['Glacial Chasm', 'disruption'],
  ['Grand Arbiter Augustin IV', 'disruption'],
  ['Humility', 'disruption'],
  ['Narset, Parter of Veils', 'disruption'],
  ['Notion Thief', 'disruption'],
  ['Opposition Agent', 'disruption'],
  ['Orcish Bowmasters', 'disruption'],
  ["Teferi's Protection", 'disruption'],
  ['Tergrid, God of Fright', 'disruption'],
  ['The Tabernacle at Pendrell Vale', 'disruption'],
  ['Crop Rotation', 'tutor'],
  ['Demonic Consultation', 'tutor'],
  ['Demonic Tutor', 'tutor'],
  ['Enlightened Tutor', 'tutor'],
  ['Entomb', 'tutor'],
  ['Gamble', 'tutor'],
  ['Gifts Ungiven', 'tutor'],
  ['Imperial Seal', 'tutor'],
  ['Intuition', 'tutor'],
  ['Mystical Tutor', 'tutor'],
  ['Natural Order', 'tutor'],
  ['Survival of the Fittest', 'tutor'],
  ['Tainted Pact', 'tutor'],
  ['Vampiric Tutor', 'tutor'],
  ['Worldly Tutor', 'tutor'],
  ["Bolas's Citadel", 'advantage'],
  ['Field of the Dead', 'advantage'],
  ['Griselbrand', 'advantage'],
  ["Jeska's Will", 'advantage'],
  ['Mana Drain', 'advantage'],
  ['Necropotence', 'advantage'],
  ['Rhystic Study', 'advantage'],
  ['Seedborn Muse', 'advantage'],
  ['Smothering Tithe', 'advantage'],
  ['Sylvan Primordial', 'advantage'],
  ['The One Ring', 'advantage'],
  ['Ancient Tomb', 'fastmana'],
  ['Chrome Mox', 'fastmana'],
  ["Gaea's Cradle", 'fastmana'],
  ['Gemstone Caverns', 'fastmana'],
  ['Grim Monolith', 'fastmana'],
  ["Lion's Eye Diamond", 'fastmana'],
  ['Mana Vault', 'fastmana'],
  ["Mishra's Workshop", 'fastmana'],
  ['Mox Amber', 'fastmana'],
  ['Mox Diamond', 'fastmana'],
  ['Mox Opal', 'fastmana'],
  ["Serra's Sanctum", 'fastmana'],
  ['Ad Nauseam', 'combo'],
  ['Displacer Kitten', 'combo'],
  ["Thassa's Oracle", 'combo'],
  ['Underworld Breach', 'combo'],
];

const CATEGORY_NAMES = {
  disruption: 'disruption',
  tutor: 'tutors',
  advantage: 'resource_advantage',
  fastmana: 'permanent_fast_mana',
  combo: 'combo_pieces',
};

const BANNED = [
  'Ancestral Recall',
  'Balance',
  'Black Lotus',
  'Channel',
  'Chaos Orb',
  'Dockside Extortionist',
  'Emrakul, the Aeons Torn',
  'Erayo, Soratami Ascendant',
  'Falling Star',
  'Fastbond',
  'Flash',
  'Golos, Tireless Pilgrim',
  'Hullbreacher',
  'Iona, Shield of Emeria',
  'Jeweled Lotus',
  'Karakas',
  'Leovold, Emissary of Trest',
  'Library of Alexandria',
  'Limited Resources',
  'Mana Crypt',
  'Mox Emerald',
  'Mox Jet',
  'Mox Pearl',
  'Mox Ruby',
  'Mox Sapphire',
  'Nadu, Winged Wisdom',
  'Paradox Engine',
  'Primeval Titan',
  'Prophet of Kruphix',
  'Recurring Nightmare',
  'Rofellos, Llanowar Emissary',
  'Shahrazad',
  'Sundering Titan',
  'Time Vault',
  'Time Walk',
  'Tinker',
  'Tolarian Academy',
  'Trade Secrets',
  'Upheaval',
  "Yawgmoth's Bargain",
];

const QUANTITY_EXCEPTIONS = [
  ['Relentless Rats', null],
  ['Rat Colony', null],
  ['Shadowborn Apostle', null],
  ['Persistent Petitioners', null],
  ["Dragon's Approach", null],
  ['Seven Dwarves', 7],
];

function gcEntry(name, category) {
  const oracleId = ORACLE_IDS[name];
  if (!oracleId) throw new Error(`missing oracle id for ${name}`);
  return { name, oracleId, category: category === null ? null : CATEGORY_NAMES[category] };
}

function banEntry(name, scope = 'everywhere') {
  const oracleId = ORACLE_IDS[name];
  if (!oracleId) throw new Error(`missing oracle id for ${name}`);
  return { name, oracleId, scope };
}

function exceptionEntry([name, maxCopies]) {
  const oracleId = ORACLE_IDS[name];
  if (!oracleId) throw new Error(`missing oracle id for ${name}`);
  return { name, oracleId, maxCopies };
}

function playPatterns() {
  return {
    extraTurns: [gcEntry('Time Warp', null)],
    massLandDenial: [
      'Armageddon',
      'Ravages of War',
      'Jokulhaups',
      'Obliterate',
      'Decree of Annihilation',
      'Devastation',
    ].map((name) => gcEntry(name, null)),
    twoCardCombos: [
      { cards: [gcEntry('Kiki-Jiki, Mirror Breaker', null), gcEntry('Deceiver Exarch', null)] },
    ],
  };
}

/**
 * Deterministic recursive key-sorted serialization. Mirrors
 * `stableStringify` in packages/domain/src/hashing.ts exactly: the digest
 * stored in each file is recomputed with that function by the loader.
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const fields = entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${fields.join(',')}}`;
}

function digestOf(value) {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function writeRuleset(ruleset) {
  const withoutDigest = { ...ruleset, digest: '' };
  const digest = digestOf(withoutDigest);
  const withDigest = { ...ruleset, digest };
  const file = path.join(outDir, `${ruleset.id}.json`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(withDigest, null, 2)}\n`);
  console.log(
    `wrote ${file} (${ruleset.gameChangers.length} game changers, ${ruleset.banned.length} bans)`,
  );
}

const commonQuantityExceptions = QUANTITY_EXCEPTIONS.map(exceptionEntry);
const commonPlayPatterns = playPatterns();

writeRuleset({
  schemaVersion: 1,
  id: 'commander-2026-12-14',
  format: 'commander',
  effectiveDate: '2026-12-14',
  status: 'reviewed',
  sources: [
    'https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026',
    'https://magic.wizards.com/en/news/announcements/commander-banned-and-restricted-december-14-2026',
    'https://magic.wizards.com/en/formats/commander',
  ],
  reviewer: 'Zachary',
  reviewedAt: '2026-12-29T03:05:09Z',
  brackets: {
    1: {
      name: 'Exhibition',
      maxGameChangers: 0,
      maxPermanentFastManaGameChangers: 0,
      twoCardCombos: 'barred',
      extraTurns: 'single-intent-only',
      massLandDenial: 'barred',
    },
    2: {
      name: 'Battlecruiser',
      maxGameChangers: 0,
      maxPermanentFastManaGameChangers: 0,
      twoCardCombos: 'barred',
      extraTurns: 'single-intent-only',
      massLandDenial: 'barred',
    },
    3: {
      name: 'Clash',
      maxGameChangers: 3,
      maxPermanentFastManaGameChangers: 0,
      twoCardCombos: 'barred',
      extraTurns: 'single-intent-only',
      massLandDenial: 'barred',
    },
    4: {
      name: 'High-Power',
      maxGameChangers: 6,
      maxPermanentFastManaGameChangers: 3,
      twoCardCombos: 'allowed',
      extraTurns: 'allowed',
      massLandDenial: 'barred',
    },
    5: {
      name: 'Unlimited',
      maxGameChangers: null,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'allowed',
      extraTurns: 'allowed',
      massLandDenial: 'allowed',
    },
  },
  gameChangers: GC_DECEMBER.map(([name, category]) => gcEntry(name, category)),
  banned: BANNED.map((name) => banEntry(name)),
  companionOnlyBans: [banEntry('Lutri, the Spellchaser', 'companion')],
  categoryBans: [
    { pattern: 'conspiracy', note: 'All cards with the Card Type Conspiracy.' },
    { pattern: 'ante', note: 'All cards that reference playing for ante.' },
    {
      pattern: 'offensive',
      note: 'Cards whose art, text, name, or combination thereof are racially or culturally offensive.',
    },
  ],
  quantityExceptions: commonQuantityExceptions,
  playPatterns: commonPlayPatterns,
  manualReviewRequired: false,
  notes:
    'Sol Ring is not a Game Changer as of this update. Bracket 3 bans Permanent Fast Mana Game Changers and two-card combos outright; Bracket 4 allows up to six Game Changers of which up to three may be Permanent Fast Mana, and still bars mass land denial. Extra-turn wording is intent-based ("do you intend to take more than one additional turn"); the >1 extra-turn card heuristic is a play-pattern review flag, not a legality check.',
});

// Pre-update snapshot: the December additions and unbans had not happened, and
// Coalition Victory / Consecrated Sphinx / Panoptic Mirror were still on the
// list. Categories did not exist before December 14, 2026 (category: null).
const decemberAdditions = new Set([
  'Griselbrand',
  'Sylvan Primordial',
  'Entomb',
  'Demonic Consultation',
  'Tainted Pact',
  'Displacer Kitten',
  'Mana Drain',
  'Mox Opal',
  'Mox Amber',
  'Gemstone Caverns',
]);
const decemberRemovals = new Set([
  'Biorhythm',
  'Coalition Victory',
  'Consecrated Sphinx',
  'Panoptic Mirror',
]);

writeRuleset({
  schemaVersion: 1,
  id: 'commander-2026-02-09',
  format: 'commander',
  effectiveDate: '2026-02-09',
  status: 'draft',
  sources: [
    'https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-february-9-2026',
    'https://magic.wizards.com/en/news/announcements/introducing-commander-brackets-beta',
  ],
  reviewer: null,
  reviewedAt: null,
  // Pre-December bracket labels were different and are not load-bearing for
  // the audit engine; names are null rather than guessed. The rule shapes that
  // matter for R04 are the Game Changers membership, the ban list, and the
  // absence of the fast-mana cap in Bracket 3.
  brackets: {
    1: {
      name: null,
      maxGameChangers: 0,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'barred',
      extraTurns: 'no-chaining',
      massLandDenial: 'barred',
    },
    2: {
      name: null,
      maxGameChangers: 0,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'barred',
      extraTurns: 'no-chaining',
      massLandDenial: 'barred',
    },
    3: {
      name: null,
      maxGameChangers: 3,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'barred-before-turn-six',
      extraTurns: 'no-chaining',
      massLandDenial: 'barred',
    },
    4: {
      name: null,
      maxGameChangers: 6,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'barred-before-turn-six',
      extraTurns: 'no-chaining',
      massLandDenial: 'barred',
    },
    5: {
      name: null,
      maxGameChangers: null,
      maxPermanentFastManaGameChangers: null,
      twoCardCombos: 'allowed',
      extraTurns: 'allowed',
      massLandDenial: 'allowed',
    },
  },
  gameChangers: [
    ...GC_DECEMBER.filter(([name]) => !decemberAdditions.has(name)).map(([name]) =>
      gcEntry(name, null),
    ),
    ...['Coalition Victory', 'Consecrated Sphinx', 'Panoptic Mirror'].map((name) =>
      gcEntry(name, null),
    ),
  ],
  banned: [...BANNED, 'Griselbrand', 'Sylvan Primordial'].map((name) => banEntry(name)),
  companionOnlyBans: [banEntry('Lutri, the Spellchaser', 'companion')],
  categoryBans: [
    { pattern: 'conspiracy', note: 'All cards with the Card Type Conspiracy.' },
    { pattern: 'ante', note: 'All cards that reference playing for ante.' },
    {
      pattern: 'offensive',
      note: 'Cards whose art, text, name, or combination thereof are racially or culturally offensive.',
    },
  ],
  quantityExceptions: commonQuantityExceptions,
  playPatterns: commonPlayPatterns,
  manualReviewRequired: true,
  notes:
    'Historical snapshot for dated legality comparisons (PLAN.md 10.2). Reflects the bracket/GC state between the February 9, 2026 and December 14, 2026 updates: Griselbrand and Sylvan Primordial banned, Sol Ring still a Game Changer, no fast-mana restriction in Bracket 3, and the pre-December "no two-card combos before turn six" / "no chaining extra turns" wording. Bracket names are the pre-renaming labels.',
});
