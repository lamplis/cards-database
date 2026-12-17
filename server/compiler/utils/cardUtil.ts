/* eslint-disable sort-keys */
import pathLib from 'node:path'
import type { Card, Set, SupportedLanguages, Types, variant_detailed, VariantStamps, VariantType } from '../../../interfaces'
import type { CardResume, Card as CardSingle, variant_detailed as ApiVariantDetailed } from '../../../meta/definitions/api'
import { getSet, getSets, setToSetSimple } from './setUtil'
import translate from './translationUtil'
import { DB_PATH, cardIsLegal, fetchRemoteFile, getDataFolder, getLastEdit, resolveText, smartGlob } from './util'
import { objectMap, objectPick } from '@dzeio/object-util'
import { formatVariant, variantToIdentifier } from "./variantUtil.ts";

export type PlayReprintOrigin = {
	serieId: string
	setId: string
	localId: string
}

export type PlayReprintSetRef = {
	id: string
	serieId: string
	officialAbbreviation?: string
}

/**
 * Map a Play! prize-pack local id (origin abbreviation + number, or SWSH###)
 * to the original set's CDN local id. Does not consult the asset manifest.
 */
export function resolvePlayReprintOrigin(
	localId: string,
	sets: ReadonlyArray<PlayReprintSetRef>
): PlayReprintOrigin | undefined {
	if (/^SWSH\d+$/.test(localId)) {
		return { serieId: 'swsh', setId: 'swshp', localId }
	}

	const byAbbreviation = new Map<string, Array<string>>()
	const setById = new Map<string, PlayReprintSetRef>()
	for (const set of sets) {
		setById.set(set.id, set)
		const official = set.officialAbbreviation
		if (!official) {
			continue
		}
		const ids = byAbbreviation.get(official) ?? []
		if (!ids.includes(set.id)) {
			ids.push(set.id)
		}
		byAbbreviation.set(official, ids)
	}

	const uniqueAbbreviations = [...byAbbreviation.entries()]
		.filter(([, ids]) => ids.length === 1)
		.map(([abbreviation]) => abbreviation)
		.sort((a, b) => b.length - a.length)

	for (const abbreviation of uniqueAbbreviations) {
		if (!localId.startsWith(abbreviation)) {
			continue
		}
		const remainder = localId.slice(abbreviation.length)
		if (!/^\d+$/.test(remainder)) {
			continue
		}
		const setId = byAbbreviation.get(abbreviation)?.[0]
		const set = setId ? setById.get(setId) : undefined
		if (!set) {
			continue
		}
		return {
			serieId: set.serieId,
			setId: set.id,
			localId: remainder.padStart(3, '0')
		}
	}
	return undefined
}

/**
 * Map a printed reprint local id (`CODE-NUMBER`, such as `BS-004` or `SV02-203`)
 * to the original set's CDN path. Does not consult the asset manifest.
 *
 * `CODE` matches the longest space-free English series alias derived from the
 * set id (`sv02` -> `SV02`), then the official abbreviation (`base1` -> `BS`).
 * A code owned by more than one set does not match.
 */
const EN_SERIES_PREFIX_BY_SET_KEY: Record<string, string> = {
	sv: 'SV',
	swsh: 'SWSH',
	sm: 'SM',
	xy: 'XY',
	bw: 'BW',
	dp: 'DP',
	pl: 'PL',
	hgss: 'HGSS',
	ex: 'EX',
	neo: 'N'
}

function spaceFreeEnglishSeriesAliases(setId: string): string[] {
	const match = /^([a-z]+)(\d+)$/i.exec(setId)
	if (!match) {
		return []
	}
	const prefix = EN_SERIES_PREFIX_BY_SET_KEY[match[1].toLowerCase()]
	if (!prefix) {
		return []
	}
	const digits = match[2]
	const unpadded = String(Number(digits))
	return [...new globalThis.Set([`${prefix}${digits}`, `${prefix}${unpadded}`])]
}

function reprintCodeOwners(sets: ReadonlyArray<PlayReprintSetRef>): Map<string, string> {
	const owners = new Map<string, globalThis.Set<string>>()
	const add = (code: string | undefined, setId: string) => {
		if (!code || /\s/.test(code)) {
			return
		}
		const key = code.toUpperCase()
		const ids = owners.get(key) ?? new globalThis.Set<string>()
		ids.add(setId)
		owners.set(key, ids)
	}
	for (const set of sets) {
		for (const alias of spaceFreeEnglishSeriesAliases(set.id)) {
			add(alias, set.id)
		}
		add(set.officialAbbreviation, set.id)
	}
	const unique = new Map<string, string>()
	for (const [code, ids] of owners) {
		if (ids.size === 1) {
			unique.set(code, [...ids][0])
		}
	}
	return unique
}

export function resolveClassicCollectionOrigin(
	localId: string,
	sets: ReadonlyArray<PlayReprintSetRef>
): PlayReprintOrigin | undefined {
	const match = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(localId.trim())
	if (!match) {
		return undefined
	}
	const setId = reprintCodeOwners(sets).get(match[1].toUpperCase())
	const set = setId ? sets.find((candidate) => candidate.id === setId) : undefined
	if (!set) {
		return undefined
	}
	const stripped = match[2].replace(/^0+/, '')
	return {
		serieId: set.serieId,
		setId: set.id,
		localId: stripped.length > 0 ? stripped : '0'
	}
}

let playOriginSets: Promise<Array<PlayReprintSetRef>> | undefined

function loadPlayOriginSets(): Promise<Array<PlayReprintSetRef>> {
	if (!playOriginSets) {
		playOriginSets = getSets('*', 'en').then((sets) => sets.map((set) => ({
			id: set.id,
			serieId: set.serie.id,
			officialAbbreviation: set.abbreviations?.official
		})))
	}
	return playOriginSets
}


/**
 * Language folder for a reprint origin scan.
 * Prefer the requested language. When that scan is missing, use English.
 * Returns null when neither folder lists the card.
 */
export function reprintOriginPictureLanguage(
	requested: string,
	manifestHasRequested: boolean,
	manifestHasEnglish: boolean
): string | null {
	if (manifestHasRequested) {
		return requested
	}
	if (requested !== 'en' && manifestHasEnglish) {
		return 'en'
	}
	return null
}

export async function getCardPictures(cardId: string, card: Card, lang: SupportedLanguages): Promise<string | undefined> {

	// Numbered 30th scans are on the CDN under me/30th, not the set id 30C,
	// and they are absent from datas.json. Letter ids (RGB Mew R/G/B) 404
	// and must stay empty. Printed reprint ids (BS-058, SV02-203) reuse the origin scan.
	if (card.set.id === '30C' && /^\d+$/.test(String(cardId))) {
		return `https://assets.tcgdex.net/${lang}/me/30th/${cardId}`
	}

	try {
		const file = await fetchRemoteFile('https://assets.tcgdex.net/datas.json')
		const fileExists = Boolean(file[lang]?.[card.set.serie.id]?.[card.set.id]?.[cardId])
		if (fileExists) {
			return `https://assets.tcgdex.net/${lang}/${card.set.serie.id}/${card.set.id}/${cardId}`
		}
		if (card.set.id === '30C') {
			const origin = resolveClassicCollectionOrigin(String(cardId), await loadPlayOriginSets())
			if (origin) {
				const hasRequested = Boolean(file[lang]?.[origin.serieId]?.[origin.setId]?.[origin.localId])
				const hasEnglish = Boolean(file.en?.[origin.serieId]?.[origin.setId]?.[origin.localId])
				const pictureLanguage = reprintOriginPictureLanguage(lang, hasRequested, hasEnglish)
				if (pictureLanguage) {
					return `https://assets.tcgdex.net/${pictureLanguage}/${origin.serieId}/${origin.setId}/${origin.localId}`
				}
			}
		}
		if (card.set.serie.id === 'play') {
			const origin = resolvePlayReprintOrigin(String(cardId), await loadPlayOriginSets())
			const originExists = Boolean(origin && file[lang]?.[origin.serieId]?.[origin.setId]?.[origin.localId])
			if (origin && originExists) {
				return `https://assets.tcgdex.net/${lang}/${origin.serieId}/${origin.setId}/${origin.localId}`
			}
		}
	} catch {
		return undefined
	}
	return undefined
}

export async function cardToCardSimple(id: string, card: Card, lang: SupportedLanguages): Promise<CardResume> {
	const cardName = resolveText(card.name, lang)
	if (!cardName) {
		throw new Error(`Card (${card.set.id}-${id}) has no name in (${lang})`)
	}
	const img = await getCardPictures(id, card, lang)
	return {
		id: `${card.set.id}-${id}`,
		image: img,
		localId: id,
		name: cardName
	}
}

export function variantsDetailedToVariants(variants_detailed: Array<variant_detailed>): CardSingle['variants'] {
	return {
		firstEdition: variants_detailed?.some((variant) => variant.stamp?.some((stamp) => stamp === '1st-edition')) ?? false,
		holo: variants_detailed?.some((variant) => variant.type === 'holo') ?? false,
		normal: variants_detailed?.some((variant) => variant.type === 'normal') ?? false,
		reverse: variants_detailed?.some((variant) => variant.type === 'reverse') ?? false,
		wPromo: variants_detailed?.some((variant) => variant.stamp?.some((stamp) => stamp === 'w-Promo' as VariantStamps)) ?? false
	}
}

export function variantsToVariantsDetailed(variants: CardSingle['variants'],lang: SupportedLanguages): Array<ApiVariantDetailed> {
	const result: Array<ApiVariantDetailed> = [];
	const addVariant = (type: string, stamps: string[] = []) => {
		result.push({
			type: type as VariantType,
			size: translate('variantSize', "standard", lang) as any,
			stamp: stamps.length > 0 ? stamps as Array<VariantStamps> : undefined,
			variantId: "generated"
		});
	};

	if (typeof variants?.normal === 'boolean' ? variants.normal : true) {
		addVariant('normal');
		if (variants?.firstEdition) addVariant('normal', ['1st-edition']);
		if (variants?.wPromo) addVariant('normal', ['w-Promo']);
	}
	if (typeof variants?.reverse === 'boolean' ? variants.reverse : false) {
		addVariant('reverse');
		if (variants?.firstEdition) addVariant('reverse', ['1st-edition']);
	}
	if (typeof variants?.holo === 'boolean' ? variants.holo : false) {
		addVariant('holo');
		if (variants?.firstEdition) addVariant('holo', ['1st-edition']);
	}

	return result.length > 0 ? result : undefined;
}

export function buildSetNumber(localId: string, card: Card): CardSingle['set_number'] {
	const normalizedId = localId.toString()
	const prefix = normalizedId.match(/^([A-Z]+)\d/)?.[1]
	const subsetCount = prefix ? card.set.subsets?.[prefix]?.cardCount?.official : undefined
	const officialCount = subsetCount ?? card.set.cardCount?.official
	const numericMatch = normalizedId.match(/(\d+)/)
	const denominator = officialCount && officialCount > 0
		? (prefix && subsetCount ? `${prefix}${officialCount}` : officialCount.toString())
		: undefined

	return {
		text: denominator ? `${normalizedId}/${denominator}` : normalizedId,
		nominator: normalizedId,
		numeric: numericMatch ? parseInt(numericMatch[1], 10) : undefined,
		denominator
	}
}

// eslint-disable-next-line max-lines-per-function
export async function cardToCardSingle(localId: string, card: Card, lang: SupportedLanguages): Promise<CardSingle> {
	const image = await getCardPictures(localId, card, lang)

	if (!card.name[lang]) {
		throw new Error(`Card (${localId}) dont exist in (${lang})`)
	}

	return {
		category: translate('category', card.category, lang) as any,
		id: `${card.set.id}-${localId}`,
		illustrator: card.illustrator,
		image,
		localId,
		set_number: buildSetNumber(localId, card),
		name: resolveText(card.name, lang) as string,

		rarity: translate('rarity', card.rarity, lang) as any,
		set: await setToSetSimple(card.set, lang),

		variants : Array.isArray(card.variants) ?
			variantsDetailedToVariants(card.variants) : {
			firstEdition: typeof card.variants?.firstEdition === 'boolean' ? card.variants.firstEdition : false,
			holo: typeof card.variants?.holo === 'boolean' ? card.variants.holo : false,
			normal: typeof card.variants?.normal === 'boolean' ? card.variants.normal : true,
			reverse: typeof card.variants?.reverse === 'boolean' ? card.variants.reverse : false,
			wPromo: typeof card.variants?.wPromo === 'boolean' ? card.variants.wPromo : false
		},

		variants_detailed: Array.isArray(card.variants)
			? await Promise.all(card.variants.map(async (variant, index) => {
				const variantId = variantToIdentifier(variant);
				let formattedVariant = formatVariant(variant,lang)

				return {
					...formattedVariant,
					variantId,
					image
				} as ApiVariantDetailed
			}))
			: (variantsToVariantsDetailed(card.variants, lang) ?? []).map((v) => ({ ...v, image })),

		dexId: card.dexId,
		cameoDexIds: card.cameoDexIds,
		hp: card.hp,
		types: card.types?.map((t) => translate('types', t, lang)) as Array<Types>,
		evolveFrom: card.evolveFrom && resolveText(card.evolveFrom, lang),
		weight: card.weight,
		description: card.description ? resolveText(card.description, lang) as string : undefined,
		level: card.level,
		stage: translate('stage', card.stage, lang) as any,
		suffix: translate('suffix', card.suffix, lang) as any,
		item: card.item ? {
			name: resolveText(card.item.name, lang),
			effect: resolveText(card.item.effect, lang)
		} : undefined,

		abilities: card.abilities?.map((el) => ({
			type: translate('abilityType', el.type, lang) as any,
			name: resolveText(el.name, lang),
			effect: resolveText(el.effect, lang)
		})),

		attacks: card.attacks?.map((el) => ({
			cost: el.cost?.map((t) => translate('types', t, lang)) as Array<Types>,
			name: resolveText(el.name, lang) as string,
			effect: el.effect ? resolveText(el.effect, lang) : undefined,
			damage: el.damage
		})),
		weaknesses: card.weaknesses?.map((el) => ({
			type: translate('types', el.type, lang) as Types,
			value: el.value
		})),

		resistances: card.resistances?.map((el) => ({
			type: translate('types', el.type, lang) as Types,
			value: el.value
		})),

		retreat: card.retreat,

		effect: card.effect ? resolveText(card.effect, lang) : undefined,

		trainerType: translate('trainerType', card.trainerType, lang) as any,
		energyType: translate('energyType', card.energyType, lang) as any,
		regulationMark: card.regulationMark,

		legal: {
			standard: cardIsLegal('standard', card, localId),
			expanded: cardIsLegal('expanded', card, localId)
		},
		boosters: card.boosters ? objectMap(objectPick(card.set.boosters, ...card.boosters), (booster, id) => ({
			id: `boo_${card.set.id}-${id}`,
			name: resolveText(booster.name, lang),
			// images will be coming soon...
		})) : undefined,
		updated: await getCardLastEdit(localId, card, lang),

		thirdParty: card.thirdParty ?? resolveRootThirdPartyFromVariants(card.variants)
	}
}

/**
 * Retrocompat helper: reconstruct the deprecated root-level `thirdParty`
 * payload from the first `variant_detailed` entry that carries one. Cards
 * migrated to variant-level `thirdParty` (see e.g. the Base Set migration)
 * no longer declare `card.thirdParty` directly; consumers that still read
 * the root field would otherwise see it drop to `undefined` in the
 * compiled JSON. This keeps the JSON surface byte-compatible while the
 * ecosystem migrates to `variants_detailed[*].thirdParty`.
 */
function resolveRootThirdPartyFromVariants(
	variants: Card['variants'] | undefined
): { cardmarket?: number; tcgplayer?: number } | undefined {
	if (!Array.isArray(variants)) {
		return undefined
	}
	const primary = variants.find((v) => v && typeof v === 'object' && 'thirdParty' in v && (v as variant_detailed).thirdParty)
	return primary ? (primary as variant_detailed).thirdParty : undefined
}

/**
 *
 * @param setName the setname of the card
 * @param id the local id of the card
 * @returns [the local id, the Card object]
 */
export async function getCard(set: Set, id: string, lang: SupportedLanguages): Promise<Card> {
	try {
		return (await import(`../../${DB_PATH}/${getDataFolder(lang)}/${set.serie.name.en ?? set.serie.name[lang]}/${set.name.en ?? set.name[lang]}/${id}.ts`)).default
	} catch {
		return (await import(`../../${DB_PATH}/${getDataFolder(lang)}/${set.serie.id}/${set.id}/${id}.ts`)).default
	}
}

/**
 * Get cards filtered by the language they are available in
 * @param lang the language of the cards
 * @param set the set to filter in (optional)
 * @returns An array with the 0 = localId, 1 = Card Object
 */
export async function getCards(lang: SupportedLanguages, set?: Set): Promise<Array<[string, Card]>> {
	let cards = await smartGlob(`${DB_PATH}/${getDataFolder(lang)}/${(set && (set.serie.name.en ?? set.serie.name[lang])) ?? '*'}/${(set && (set.name.en ?? set.name[lang])) ?? '*'}/*.ts`)
	if (cards.length === 0) {
		cards = await smartGlob(`${DB_PATH}/${getDataFolder(lang)}/${(set && set.serie.id) ?? '*'}/${(set && set.id) ?? '*'}/*.ts`)
	}
	const list: Array<[string, Card]> = []
	for (const path of cards) {
		let items = path.split(pathLib.sep)
		items = items.slice(items.length - 3)

		// get the card id
		let id = items[2]
		id = id.substring(0, id.lastIndexOf('.'))

		// get it's set name
		const setName = items[1]

		// get it's serie name
		const serieName = items[0]

		const set = await getSet(setName, serieName, lang)

		if (!(lang in set.name)) {
			continue
		}

		// console.log(path, id, set, lang)
		const c = await getCard(set, id, lang)
		if (!c.name[lang]) {
			continue
		}
		list.push([id, c])
	}

	// Sort by id when possible
	return list.sort(([a], [b]) => {
		const ra = parseInt(a, 10)
		const rb = parseInt(b, 10)
		if (!isNaN(ra) && !isNaN(rb)) {
			return ra - rb
		}
		return a >= b ? 1 : -1
	})
}


export function enhanceTrainerLegality(
	compiled: Array<CardSingle>,
	originals: Array<[string, Card]>,
): Array<CardSingle> {
	const nameToLegal = new Map<string, { standard: boolean; expanded: boolean }>()

	for (let i = 0; i < compiled.length; i++) {
		const original = originals[i]?.[1]
		if (!original || original.category !== 'Trainer') continue

		const enName = original.name.en
		if (!enName) continue

		const legal = compiled[i].legal
		const existing = nameToLegal.get(enName) ?? { standard: false, expanded: false }
		existing.standard = existing.standard || Boolean(legal?.standard)
		existing.expanded = existing.expanded || Boolean(legal?.expanded)
		nameToLegal.set(enName, existing)
	}

	return compiled.map((card, i) => {
		const original = originals[i]?.[1]
		if (!original || original.category !== 'Trainer') return card

		const enName = original.name.en
		if (!enName) return card

		const merged = nameToLegal.get(enName)
		if (!merged) return card

		return {
			...card,
			legal: { standard: merged.standard, expanded: merged.expanded },
		}
	})
}

export async function getCardLastEdit(localId: string, card: Card, lang: SupportedLanguages): Promise<string> {
	try {
		const path = `../${getDataFolder(lang)}/${card.set.serie.name.en}/${card.set.name.en ?? card.set.name.fr}/${localId}.ts`
		return getLastEdit(path)
	} catch (e) {
		try {
			const path = `../${getDataFolder(lang)}/${card.set.serie.id}/${card.set.id}/${localId}.ts`
			return getLastEdit(path)
		} catch (e2) {
			console.error(card)
			console.error(e)
			throw e2
		}
	}
}
