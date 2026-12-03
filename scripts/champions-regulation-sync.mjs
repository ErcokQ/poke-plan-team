import { readFile, writeFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = async (file) => JSON.parse(await readFile(path.join(repo, file), 'utf8'))

// Apply reviewed editorial data to existing snapshots without refetching the whole Dex.
// dex-sync also calls this after a full rebuild, so the regulation survives regeneration.
export async function syncChampionsRegulation() {
  const previous = await readJson('data/champions/regulation-m-c.source.json')
  const current = await readJson('data/champions/regulation-m-d.source.json')
  const inheritedLearnsets = Object.fromEntries(
    Object.entries(current.learnsetAliases).map(([formId, baseId]) => {
      const learnset = current.learnsets[baseId]
      if (!learnset) throw new Error(`Missing Champions learnset for ${baseId}`)
      return [formId, learnset]
    }),
  )
  const regulation = {
    ...current,
    newPokemonIds: [...previous.newPokemonIds, ...current.newPokemonIds],
    newMegaIds: [...previous.newMegaIds, ...current.newMegaIds],
    availableItemIds: [...previous.availableItemIds, ...current.additionalItemIds],
    learnsets: { ...previous.learnsets, ...current.learnsets, ...inheritedLearnsets },
    moveOverrides: { ...previous.moveOverrides, ...current.moveOverrides },
    moveFlags: previous.moveFlags,
  }
  const availability = await readJson('data/champions/availability.source.json')
  const forms = await readJson('data/champions/form-overrides.source.json')
  const regulationPokemonIds = new Set([...regulation.newPokemonIds, ...regulation.newMegaIds])
  const itemIds = new Set(regulation.availableItemIds)
  const formAbilities = new Map(forms.entries.map((entry) => [entry.formId, entry.abilityIds]))
  const pending = []
  for (const locale of ['es', 'en']) {
    const folder = `public/dex-snapshots/${locale}`
    const catalog = await readJson(`${folder}/catalog.json`)
    for (const item of current.catalogItems) {
      if (!catalog.items.some((existing) => existing.id === item.id)) {
        const { nameEs, ...entry } = item
        catalog.items.push({ ...entry, name: locale === 'es' ? nameEs : entry.name })
      }
    }
    const moveMap = new Map(catalog.moves.map((move) => [move.id, move]))
    const pokemonMap = new Map(catalog.pokemon.map((pokemon) => [pokemon.id, pokemon]))
    for (const id of regulationPokemonIds) {
      if (!pokemonMap.has(id)) throw new Error(`Missing Pokemon in ${locale}: ${id}`)
    }
    for (const ability of forms.abilities) {
      const entry = {
        id: ability.id,
        name: ability[locale === 'es' ? 'nameEs' : 'nameEn'],
        shortEffect: ability[locale === 'es' ? 'shortEffectEs' : 'shortEffectEn'],
        effect: ability[locale === 'es' ? 'effectEs' : 'effectEn'],
      }
      const index = catalog.abilities.findIndex((existing) => existing.id === entry.id)
      if (index < 0) catalog.abilities.push(entry)
      else catalog.abilities[index] = entry
    }
    for (const ability of catalog.abilities) {
      const override = current.abilityOverrides[ability.id]
      if (!override) continue
      for (const field of ['shortEffect', 'effect']) {
        const value = override[`${field}${locale === 'es' ? 'Es' : 'En'}`]
        if (value) ability[field] = value
      }
    }
    const abilityMap = new Map(catalog.abilities.map((ability) => [ability.id, ability]))
    for (const pokemon of catalog.pokemon) {
      if (pokemon.id === 'meowstic-mega') {
        pokemon.requiredItemId = 'meowsticite'
        pokemon.suggestedItems = ['meowsticite']
      }
      if (regulation.newMegaIds.includes(pokemon.id)) {
        pokemon.abilities = formAbilities.get(pokemon.id)
        if (!pokemon.requiredItemId || !itemIds.has(pokemon.requiredItemId)) {
          throw new Error(`Missing legal Mega Stone for ${pokemon.id}`)
        }
      }
      const learnset = regulation.learnsets[pokemon.id]
      if (learnset) {
        for (const id of learnset) if (!moveMap.has(id)) throw new Error(`Missing move: ${id}`)
        pokemon.championsLearnsetMoves = learnset
      }
    }
    for (const move of catalog.moves) {
      Object.assign(move, regulation.moveOverrides[move.id] ?? {})
      const textOverride = current.moveTextOverrides[move.id]
      if (textOverride) {
        move.description = textOverride[`description${locale === 'es' ? 'Es' : 'En'}`]
        move.effect = textOverride[`effect${locale === 'es' ? 'Es' : 'En'}`]
      }
      move.tags = [...new Set([...move.tags, ...(regulation.moveFlags[move.id] ?? [])])]
    }
    for (const item of catalog.items) item.championsAvailable = itemIds.has(item.id)
    pending.push([`${folder}/catalog.json`, catalog])
    for (const file of await readdir(path.join(repo, folder))) {
      if (!/^generation\..*\.json$/.test(file)) continue
      const snapshot = await readJson(`${folder}/${file}`)
      let changed = false
      for (const profile of snapshot.profiles) {
        if (profile.abilities?.some((ability) => current.abilityOverrides[ability.id])) {
          profile.abilities = profile.abilities.map((ability) => ({
            ...ability,
            ...(abilityMap.get(ability.id) ?? {}),
          }))
          changed = true
        }
        if (regulationPokemonIds.has(profile.id)) {
          profile.gameAvailability = [
            ...new Set([...profile.gameAvailability, 'pokemon-champions']),
          ]
          changed = true
        }
        if (regulation.newMegaIds.includes(profile.id)) {
          profile.abilities = formAbilities.get(profile.id).map((id) => {
            if (!abilityMap.has(id)) throw new Error(`Missing ability: ${id}`)
            return { ...abilityMap.get(id), isHidden: false }
          })
        }
      }
      if (changed) pending.push([`${folder}/${file}`, snapshot])
    }
  }
  pending.push([
    'public/dex-snapshots/champions/availability.json',
    {
      ...availability,
      version: 'v1',
      generatedAt: regulation.reviewedAt + 'T00:00:00.000Z',
    },
  ])
  // Validate both locales before writing anything. Write matching JSON/gzip payloads.
  for (const [file, payload] of pending) {
    const target = path.join(repo, file)
    const content = `${JSON.stringify(payload, null, 2)}\n`
    await writeFile(target, content)
    await writeFile(`${target}.gz`, gzipSync(Buffer.from(content, 'utf8'), { level: 9 }))
  }
  console.log(
    `Champions M-D: ${current.newPokemonIds.length} forms, ${current.newMegaIds.length} Mega forms; ${pending.length} snapshots updated.`,
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncChampionsRegulation().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
