export const normalizeTerm = text => text.normalize('NFKC').toLowerCase().trim()

let words
export function tokenize(text) {
  words ??= new Intl.Segmenter('zh', { granularity: 'word' })
  const tokens = new Set()
  for (const word of words.segment(normalizeTerm(text))) if (word.isWordLike) tokens.add(word.segment)
  return [...tokens]
}

// Public labels may name routes, package scopes and technical parameters.
// Allow only the listed characters, even when an older record skipped validation.
export function isPublicTitle(title) {
  return typeof title === 'string' && title.trim().length > 0 && [...title].length <= 60
    && !/[^\p{L}\p{N}\p{M} _.,，。:：()（）+、·｜/&@#\[\]-]/u.test(title)
    && !/:\/\/|(?:^|\s)(?:\/\/\S|mailto:\S|www\.\S)/u.test(normalizeTerm(title))
}
