/**
 * Rough estimate of the area an irrigation setup wets, from what the app already stores: emitter type, flow rate, emitters
 * count and soil type. It is passed to the model as an ESTIMATE so every run starts from the same number instead of
 * guessing the area (1 mm of water over 1 m2 is 1 litre).
 *
 *  - Drip-like emitters (drip, drip tape, soaker hose, custom): a wetted circle whose diameter depends on the soil and grows
 *    slowly with the flow rate. Reference: a 4 L/h point emitter. Coarse sand wets about 0.3 m, sandy soils 0.3-0.6 m,
 *    loamy/clayey soils 0.9 m or more (UF/IFAS AE049); the values in between are interpolated.
 *  - Bubbler: a small basin around the plant, a fixed area.
 *  - Micro-sprinkler and spray sprinkler: a throw radius that hardly depends on the soil, a fixed area.
 *
 * Two areas are returned, because they answer different questions:
 *  - wetted area: what the emitters physically wet (depends on soil and flow); the application rate is measured on it.
 *  - served area: the ground whose water use the emitters must supply. A plant needs water for its whole root zone even
 *    when its emitter wets a narrow strip (sand), so for drip-like emitters it is never less than MIN_SERVED_AREA_M2 per emitter.
 *
 * All numbers are starting values to review; the real wetted width depends on the site.
 */

// Wetted diameter in metres of a 4 L/h point emitter, by soilType (0 Sandy ... 6 Clay)
const DRIP_DIAMETER_M = [0.35, 0.45, 0.6, 0.8, 0.9, 1.0, 1.1];
const REFERENCE_FLOW_LPH = 4;
const FLOW_EXPONENT = 0.3;               // diameter grows with flow ^ 0.3
const MIN_FLOW_FACTOR = 0.5;
const MAX_FLOW_FACTOR = 2.5;

// Fixed area in m2 served by one emitter, for the types whose coverage is set by the hardware, not the soil
const FIXED_AREA_M2 = {
    2: 7,        // micro-sprinkler / jet, about 1.5 m radius
    3: 0.8,      // bubbler basin, about 1 m diameter
    4: 20,       // spray / pop-up sprinkler, about 2.5 m radius
};

const DRIP_LIKE = new Set([0, 1, 5, 6]);
const MIN_SERVED_AREA_M2 = 0.5;          // per emitter, drip-like types only

const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * @returns {{wettedAreaM2: number, servedAreaM2: number, servedAreaPerEmitterM2: number, applicationRateMmPerHour: number}|null} null when the inputs are not usable
 */
const estimateIrrigatedArea = ({emitterType, literPerHourRate, count, soilType}) => {
    if (!Number.isInteger(emitterType) || !(literPerHourRate > 0) || !(count > 0) || !Number.isInteger(soilType)) return null;

    let areaPerEmitter;
    let servedPerEmitter;
    if (FIXED_AREA_M2[emitterType] !== undefined) {
        areaPerEmitter = FIXED_AREA_M2[emitterType];
        servedPerEmitter = areaPerEmitter;
    }
    else if (DRIP_LIKE.has(emitterType) && DRIP_DIAMETER_M[soilType] !== undefined) {
        const flowFactor = Math.min(MAX_FLOW_FACTOR, Math.max(MIN_FLOW_FACTOR, (literPerHourRate / REFERENCE_FLOW_LPH) ** FLOW_EXPONENT));
        const diameter = DRIP_DIAMETER_M[soilType] * flowFactor;
        areaPerEmitter = Math.PI * diameter * diameter / 4;
        servedPerEmitter = Math.max(areaPerEmitter, MIN_SERVED_AREA_M2);
    }
    else {
        return null;
    }

    return {
        wettedAreaM2: round(areaPerEmitter * count, 1),
        servedAreaPerEmitterM2: round(servedPerEmitter, 2),
        servedAreaM2: round(servedPerEmitter * count, 1),
        applicationRateMmPerHour: round(literPerHourRate / areaPerEmitter, 1),
    };
};

module.exports = {estimateIrrigatedArea};
