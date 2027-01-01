/** Made-up FRD dossiers in the shape of BRO's answers, shared by the FRD tests. */
/** A dossier in the shape of frdcommon.xsd, whitespace and prefix as in BRO's own example message. */
export function dossier(measurements: string, kind = "geoohmkabelBepaling"): string {
  return `<dispatchDataResponse><brocom:responseType>dispatch</brocom:responseType><dispatchDocument><FRD_O gml:id="x">
    <brocom:broId>FRD000000000900</brocom:broId><brocom:qualityRegime>IMBRO</brocom:qualityRegime><determinationType codeSpace="urn:bro:frd:DeterminationType">${kind}</determinationType>
    <registrationHistory><brocom:underReview>nee</brocom:underReview><brocom:deregistered>nee</brocom:deregistered></registrationHistory>
    <groundwaterMonitoringNet><frdcom:GroundwaterMonitoringNet><frdcom:broId>GMN000000000001</frdcom:broId></frdcom:GroundwaterMonitoringNet></groundwaterMonitoringNet>
    <groundwaterMonitoringTube><frdcom:MonitoringTube gml:id="y"><frdcom:broId>GMW000000000009</frdcom:broId><frdcom:tubeNumber>3</frdcom:tubeNumber></frdcom:MonitoringTube></groundwaterMonitoringTube>
    ${measurements}</FRD_O></dispatchDocument></dispatchDataResponse>`;
}

export const ENCODING = '<swe:TextEncoding collapseWhiteSpaces="true" decimalSeparator="." tokenSeparator="," blockSeparator=" "/>';

export function calculated(values: string, count = values.trim().split(/\s+/).length, encoding = ENCODING): string {
  return `<frdcom:relatedCalculatedApparentFormationResistance><frdcom:CalculatedApparentFormationResistance gml:id="c"><frdcom:apparentFormationResistanceSeries><swe:DataArray id="d"><swe:elementCount><swe:Count><swe:value>${count}</swe:value></swe:Count></swe:elementCount><swe:encoding>${encoding}</swe:encoding><swe:values>${values}</swe:values></swe:DataArray></frdcom:apparentFormationResistanceSeries></frdcom:CalculatedApparentFormationResistance></frdcom:relatedCalculatedApparentFormationResistance>`;
}

export function geo(date: string, inner: string): string {
  return `<relatedGeoElectricMeasurement><frdcom:GeoElectricMeasurement gml:id="m"><frdcom:measurementDate>${date}</frdcom:measurementDate><frdcom:measure><frdcom:resistance uom="Ohm">49</frdcom:resistance></frdcom:measure>${inner}</frdcom:GeoElectricMeasurement></relatedGeoElectricMeasurement>`;
}
