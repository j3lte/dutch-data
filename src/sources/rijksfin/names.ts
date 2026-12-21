/**
 * Name lists for the person check (privacy.ts): common given names, surnames and titles in the Netherlands, folded
 * (lower case, no diacritics). General knowledge, not taken from the Rijksfinanciën data. They need not be complete:
 * a name without a match is still hidden by its shape. A match only stops a weak organisation hint ("Bank", "Raad",
 * a number) from showing the name.
 */

function words(s: string): ReadonlySet<string> {
  return new Set(s.split(/\s+/).filter((w) => w !== ""));
}

export const GIVEN_NAMES = words(`
  aad aafke aart abdel abdelkader abdellah abdul abdullah abraham achmed ada adam adri adriaan adriana adrie adrianus agnes ahmed ahmet aicha
  albert alberta alex alexander alexandra ali alice alida alie alina amber amina amir amira an ana andre andrea andreas andries andrew anja anita anke ann anna
  anne annelies annemarie annemiek annet annette annie anouk ans anthony antje anton antonia antonie antonio antonius antoon ard arend ari arie arjan arjen arno arnold arthur
  astrid ayse aziz barbara bart bas bastiaan bea beatrix ben benjamin bernadette bernard bert bertus bianca bilal bob bram brahim brian brigitte
  britt bruno carel carin carina carla carlo carlos carmen carolien carolina caroline cas casper cees cecilia charles charlotte cheng chris christa christian
  christiaan christina christine christopher cindy claire clara claudia cobie colin cor cornelia cornelis corrie corine corinne cynthia daan daniel danielle danny
  david debbie demi denise dennis derk diana dick diederik dieuwke dina dinand dirk ditte dolf dominique donald dora dorien douwe eddy edgar edith eduard edward edwin
  eefje eelco eline elisabeth elise eliza elizabeth ella ellen elly els elsbeth elske emiel emil emily emine emma emre eric erica erik erika ernst erwin esmee esther
  eva eveline evelien evert fadi fatih fatima fatma feline femke ferdinand fenna fien fleur floor floris frances francesco francien francis francisca franciscus franco frank frans
  fred frederik frederique frits gea geert geertje geertruida george gerald gerard gerarda gerardus gerben gerda gerrie gerrit gert gertjan gertrude gijs gijsbert giovanni
  greet greetje grietje guus hamza hanna hannah hannie hans harm harmen harold harrie harry hasan hassan hatice hein heleen helen helena hella hendrik hendrika
  hendrikus henk hennie henny henri henriette herman hermanus hessel hetty hilda hilde hille huib hubert hugo huseyin ibrahim ida ilse imane ina ine ineke inge ingeborg ingrid
  irene iris irma isa isaac isabel isabella ismail ivan ivo ivonne jaap jack jacob jacoba jacobus jacqueline jacques jaimy james jamal jan jana jane janna janneke jannie jannes jannetje janny jantje
  jasmijn jason jasper jay jean jeanette jeannette jelle jennifer jenny jeroen jesse jessica jeffrey jim jimmy jitske jo joanna johan johanna johannes john johnny jolanda jolien jonas jonathan
  joop joost jop jordy joris jos jose josef joseph josephine joshua joyce juan judith jules julia julian julie jurgen jurre jurriaan karel karim karin karina karlijn kasper kate katharina
  katja kees kelly kemal ken kevin khadija khalid kim klaas klaasje klaus koen koos kris kristel laila lars laura leah leen leendert lena lennart leo leon leonie levi lia lianne lidia lida
  lies liesbeth lieke lieve lina linda lisa lisanne lisette lotte louis louise loes lucas lucia lucy luuk luc ludo luis luna lydia maaike maarten maartje machteld madelon magda mahmoud malika manon manuel marc marcel
  marcella marcia marco margaret margo margot margriet maria marianne marie mariette marieke marielle marije marijke marijn marika marina mario marion mariska marit maritza marjan marjolein marjolijn marjon mark marleen marlies marloes
  marlou martha martijn martin martina martine maarten mary mathieu mathijs matthijs matthias maud maurice maurits max mehmet meindert melanie melissa menno merel mia michael michel michelle michiel
  mieke mien miep mike mila milan miranda miriam mirjam mirella mo mohamed mohammad mohammed monica monique muhammad murat mustafa myrthe nadia nadine najib nancy naomi natalie natasja nathalie nelleke
  nick nicky nico nicolaas nicole niek niels nienke nina noa noah noor nora norbert olaf olga oliver olivier omar onno oscar osman otto pascal patricia patrick paul paula pauline peggy peter petra petronella
  petrus philip pien pier pierre piet pieter pieternella pim pleun quinten rachel rachid rafael ralph ramon raymond rebecca reinier reinder remco rene renee renate renske ria richard rick rik rianne riet rinus rita rob
  robbert robert roberto robin roderick roel roeland roelof roger roland rolf ron ronald ronnie rosa rose rosalie ruben rudi rudolf rudy ruth ruud ryan saar sabine said saida sam samantha samir samira samuel sander sandra
  sanne sara sarah sebastiaan selma serge sharon shirley sibel sietse sigrid silvia simon simone sjaak sjaan sjoerd sofia sofie sophia sophie stan stefan stefanie stephan stephanie steven stijn sue susan susanne suzanne sven
  sylvia tamara tanja tara ted teun theo theodora theodorus therese thea thijs thom thomas tijmen tijn tim timo tina tineke titia tjeerd tobias tom ton tonnie tony toon tristan trudy truus twan ursula vera victor vincent
  vivian walter wendy werner wessel wiebe wieger wil wilco willem willemien willemijn willemina william willy wilma wim winston wouter wubbo xander yasmin yassin yassine youssef yusuf yvette yvonne zeynep zoe
  chr jac joh ph th wm
`);

export const SURNAMES = words(`
  bakker bakkers beek bekker berg berkel bergh blom boer boers bos bosch bosman bouwman bouwmeester brink broek brouwer brouwers bruijn bruin bruyn burg dam dekker dekkers dijk dijkstra doorn driessen
  evers gelder gerritsen graaf groot haan hendriks hendrix hermans heuvel hoek hoekstra hofman hollander horst huisman jacobs jansen jansens janssen janssens jong jonge jonker kaya kok koning koster kramer kuiper kuijpers kuipers
  lange laan leeuw leeuwen linden maas martens meer meijer meyer meulen mulder mulders nguyen peeters peters pietersen polman postma post prins ridder ruiter sanders schilder schilders scholten schouten singh smeets smit smits
  smith timmerman timmermans timmer veen velde veldhuis veenstra velden verbeek verhoeven vermeer vermeulen verschoor versteeg visser vliet vos vries wal willems willemsen winter wijk wit witte wolf wolters yilmaz zanten zijlstra zwart
`);

/** Forms of address, family and estate words: what follows is a person. */
export const TITLES = words("dr drs mr mrs mw mevr mevrouw dhr hr heer ir ing prof ds fam familie erven erfgenamen weduwe wed");
