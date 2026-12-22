/**
 * The health measures of "Gezondheid per wijk en buurt" per theme, by column title. `core` ones make up a profile
 * without a theme. Any other column of the table can be asked for by name.
 */
export const THEMES = ["gezondheid", "mentaal", "eenzaamheid", "leefstijl", "omgeving", "geld"] as const;
export type Theme = (typeof THEMES)[number];

interface Entry {
  title: string;
  core?: true;
}

function core(title: string): Entry {
  return { title, core: true };
}

function extra(title: string): Entry {
  return { title };
}

export const BY_THEME: Readonly<Record<Theme, readonly Entry[]>> = {
  gezondheid: [
    core("Goed ervaren gezondheid"),
    core("Één of meer langdurige aandoeningen"),
    core("Langdurig beperkt"),
    extra("Beperkt vanwege gezondheid"),
    extra("Ernstig beperkt vanwege gezondheid"),
    extra("Één of meer lichamelijke beperkingen"),
    extra("Beperking in horen"),
    extra("Beperking in zien"),
    extra("Beperking in bewegen"),
    extra("Één of meerdere keren gevallen"),
    extra("Broze gezondheid"),
  ],
  mentaal: [
    core("Hoog risico angststoornis of depressie"),
    core("(Heel) veel stress afg. 4 weken"),
    extra("Angst-/depressiegevoelens afg. 4 weken"),
    extra("Suïcide gedachten de laatste 12 maanden"),
    extra("Lage veerkracht"),
    extra("Hoge veerkracht"),
    extra("Matig/veel regie over het eigen leven"),
  ],
  eenzaamheid: [
    core("Eenzaam"),
    core("Sterk eenzaam"),
    extra("Emotioneel eenzaam"),
    extra("Sociaal eenzaam"),
    extra("Krijgt steun van anderen"),
    extra("Mantelzorger"),
    extra("Vrijwilligerswerk"),
  ],
  leefstijl: [
    core("Overgewicht"),
    core("Ernstig overgewicht (obesitas)"),
    core("Rookt tabak"),
    core("Overmatig drinken"),
    core("Voldoet aan de beweegrichtlijn"),
    core("Wekelijks sporten"),
    extra("Drinken"),
    extra("Zwaar drinken"),
    extra("Voldoet aan de alcoholrichtlijn"),
  ],
  omgeving: [
    core("Ernstige geluidhinder wegverkeer"),
    core("Tevreden met de woonomgeving"),
    extra("Ernstige geluidhinder treinverkeer"),
    extra("Ernstige geluidhinder vliegverkeer"),
    extra("Ernstige geluidhinder door windturbines"),
    extra("Ersntige geluidhinder buren"),
    extra("Ernstige geluidhinder buren"),
    extra("Ernstige slaapverstoring wegverkeer"),
    extra("Tevreden met de woning"),
    extra("Tevreden met het groen in de omgeving"),
    extra("Kan goed verkoeling vinden binnen"),
    extra("Kan goed verkoeling vinden buiten"),
  ],
  geld: [core("Moeite met rondkomen")],
};

/** Everyday words for a measure title. */
export const ALIASES: Readonly<Record<string, string>> = {
  roken: "rookt tabak",
  roker: "rookt tabak",
  rokers: "rookt tabak",
  "goede ervaren gezondheid": "goed ervaren gezondheid",
  obesitas: "ernstig overgewicht (obesitas)",
  alcohol: "overmatig drinken",
  eenzaamheid: "eenzaam",
  stress: "(heel) veel stress",
  depressie: "hoog risico angststoornis of depressie",
  sporten: "wekelijks sporten",
  bewegen: "voldoet aan de beweegrichtlijn",
  geluidhinder: "ernstige geluidhinder wegverkeer",
  gezondheid: "goed ervaren gezondheid",
  armoede: "moeite met rondkomen",
};

/** Words with no measure of their own: the error names the nearest one first, instead of answering with it. */
export const NEAR: Readonly<Record<string, string>> = {
  vapen: "Rookt tabak",
  "e sigaret": "Rookt tabak",
};
