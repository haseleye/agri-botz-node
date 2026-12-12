const {ArduinoIoTCloud} = require('arduino-iot-js');
const ArduinoIotClient = require('@arduino/arduino-iot-client');
const rp = require('request-promise');
const Users = require('../models/users');
const Devices = require('../models/devices');
const ControlUnits = require('../models/controlUnits');
const Variables = require('../models/variables');
const {isNumeric, isFloat} = require('../utils/numberUtils');
const {generateUUID} = require('../utils/codeGenerator');
const {timeAgo} = require("../utils/dateUtils");
const { emitterTypes } = require('../lookups/irrigation');
const {isValidCity, getTimeZoneOffset} = require("../utils/gmtCities");
const DataLoggers = require('../models/dataLoggers');
const {startPendingCommand, cancelPendingCommand, watchPendingCommand} = require('./pendingCommands');

const VARIABLE_CATEGORIES = {
    SENSORS: ["soilN", "soilP", "soilK", "soilPh", "soilEc", "soilTemp", "soilMoisture", "airTemp", "airHumidity"],
    READINGS: ["sensorScheduler1", "sensorScheduler2", "sensorScheduler3", "sensorScheduler4", "sensorScheduler5", "npkState", "dhtState"],
    IRRIGATION: ["solenoid1Manual", "solenoid2Manual", "solenoid1State", "solenoid2State"],
    VALVES: ["solenoid1Scheduler1", "solenoid1Scheduler2", "solenoid1Scheduler3", "solenoid1Scheduler4", "solenoid1Scheduler5",
        "solenoid2Scheduler1", "solenoid2Scheduler2", "solenoid2Scheduler3", "solenoid2Scheduler4", "solenoid2Scheduler5"],
    INDICATORS: ["isOnline", "isActive", "batteryLevel"],
    SYSTEM: ["isTerminated"],
    SETTINGS: ["espRestart", "deepSleepMode", "gmtZone", "valveType", "pulseDuration", "isAiEnabled"]
}

const SENSORS_READINGS_PAGE_SIZE = 100;

const connectClient = () => {
    return new Promise(async (myResolve, myReject) => {
        const client = ArduinoIotClient.ApiClient.instance;
        const oauth2 = client.authentications['oauth2'];
        const clientId = process.env.CLOUD_CLIENT_ID;
        const clientSecret = process.env.CLOUD_CLIENT_SECRET;
        const options = {
            method: 'POST',
            url: 'https://api2.arduino.cc/iot/v1/clients/token',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            json: true,
            form: {
                grant_type: 'client_credentials',
                client_id: clientId,
                client_secret: clientSecret,
                audience: 'https://api2.arduino.cc/iot'
            }
        };
        await rp(options)
            .then((response) => {
                oauth2.accessToken = response['access_token'];
                const cloudApi = new ArduinoIotClient.PropertiesV2Api(client);
                myResolve(cloudApi);
            })
            .catch((err) => {
                myReject(err);
            });
    });
}

const addSite = async (req, res) => {
    try {
        const {siteName, targetUserID, user: {id: userID, role}} = await req.body;

        if (siteName === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        const siteId = generateUUID();

        const createdAt = new Date();
        const activatedAt = new Date();
        const siteData = {id: siteId, name: siteName, createdAt, activatedAt};
        if (role === 'USER') {
            await Users.findOne({_id: userID}, {sites: 1})
                .then(async (user) => {

                    let duplicated = false;
                    user.sites.map((site) => {
                        if (site.name === siteName) {
                            duplicated = true;
                        }
                    });

                    if (duplicated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.duplicated'),
                            message: {}
                        });
                    }

                    await Users.updateOne({_id: userID}, {$push: {sites: siteData}})
                        .then(() => {
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {
                                    siteInfo: {
                                        id: siteId,
                                        name: siteName,
                                        isActive: true,
                                        isTerminated: false,
                                        numberOfGadgets: 0,
                                        createdAt,
                                        activatedAt
                                    }
                                }
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });

                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
        else if (role === 'ADMIN') {
            if (targetUserID === undefined) {
                return res.status(400).json({
                    status: "failed",
                    error: req.i18n.t('iot.notComplete'),
                    message: {}
                });
            }

            if (!targetUserID.match(/^[0-9a-fA-F]{24}$/)) {
                return res.status(400).json(
                    {
                        status: "failed",
                        error: req.i18n.t('iot.invalidDataType'),
                        message: {}
                    })
            }

            await Users.findOne({_id: targetUserID}, {sites: 1})
                .then(async (user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    let duplicated = false;
                    user.sites.map((site) => {
                        if (site.name === siteName) {
                            duplicated = true;
                        }
                    });

                    if (duplicated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.duplicated'),
                            message: {}
                        });
                    }

                    await Users.updateOne({_id: targetUserID}, {$push: {sites: siteData}})
                        .then(() => {

                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {
                                    siteInfo: {
                                        id: siteId,
                                        name: siteName,
                                        isActive: true,
                                        isTerminated: false,
                                        gadgets: [],
                                        createdAt,
                                        activatedAt
                                    }
                                }
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });

                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const renameSite = async (req, res) => {
    try {
        const {siteId, newName, user: {id: userID, role}} = await req.body;

        if (siteId === undefined || newName === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        if (role === 'USER') {
            await Users.findOne({'sites.id': siteId}, {_id: 1, sites: 1})
                .then(async (user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    if (user._id.toString() !== userID) {
                        return res.status(401).json({
                            status: "failed",
                            error: req.i18n.t('iot.notPermitted'),
                            message: {}
                        });
                    }

                    let duplicated = false;
                    let isTerminated = false;
                    user.sites.map((site) => {
                        if (site.name === newName) {
                            duplicated = true;
                        }
                        if (site.id === siteId && site.isTerminated) {
                            isTerminated = true;
                        }
                    });

                    if (isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }

                    if (duplicated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.duplicated'),
                            message: {}
                        });
                    }

                    await Users.updateOne({'sites.id': siteId}, {$set: {'sites.$.name': newName}})
                        .then(() => {
                            let siteInfo = {};
                            user.sites.map((site) => {
                                if (site.id === siteId) {
                                    siteInfo = {...site.toObject()}
                                    siteInfo.name = newName;
                                    siteInfo.numberOfGadgets = site.gadgets.length;
                                    delete siteInfo.gadgets;
                                }
                            });
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {
                                    siteInfo
                                }
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
        else if (role === 'ADMIN') {
            await Users.findOne({'sites.id': siteId}, {_id: 1, sites: 1})
                .then(async (user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    let duplicated = false;
                    let isTerminated = false;
                    user.sites.map((site) => {
                        if (site.name === newName) {
                            duplicated = true;
                        }
                        if (site.id === siteId && site.isTerminated) {
                            isTerminated = true;
                        }
                    });

                    if (isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }

                    if (duplicated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.duplicated'),
                            message: {}
                        });
                    }

                    await Users.updateOne({'sites.id': siteId}, {$set: {'sites.$.name': newName}})
                        .then(() => {
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {}
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const deleteSite = async (req, res) => {
    try {
        const {siteId, user: {id: userID, role}} = await req.body;

        if (siteId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        if (role === 'USER') {
            await Users.findOne({'sites.id': siteId}, {_id: 1, sites: 1})
                .then(async (user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    let nonEmpty = false;
                    user.sites.map((site) => {
                        if (site.id === siteId) {
                            if (site.gadgets.length > 0) {
                                return nonEmpty = true;
                            }
                        }
                    });

                    if (user._id.toString() !== userID) {
                        return res.status(401).json({
                            status: "failed",
                            error: req.i18n.t('iot.notPermitted'),
                            message: {}
                        });
                    }

                    if (nonEmpty) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notEmpty'),
                            message: {}
                        });
                    }

                    await Users.updateOne({'sites.id': siteId}, {$pull: {sites: {id: siteId}}})
                        .then(() => {
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {}
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
        else if (role === 'ADMIN') {
            await Users.findOne({'sites.id': siteId}, {_id: 1, sites: 1})
                .then(async (user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    let nonEmpty = false;
                    user.sites.map((site) => {
                        if (site.id === siteId) {
                            if (site.gadgets.length > 0) {
                                return nonEmpty = true;
                            }
                        }
                    });

                    if (nonEmpty) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notEmpty'),
                            message: {}
                        });
                    }


                    await Users.updateOne({'sites.id': siteId}, {$pull: {sites: {id: siteId}}})
                        .then(() => {
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {}
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const registerControlUnit = async (req, res) => {
    try {
        const {serialNumber, attributes, firmwareVersion} = await req.body;

        if (serialNumber === undefined || attributes === undefined || firmwareVersion === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        const version = firmwareVersion.toString().split('.');
        if (version.length !== 3 || !isNumeric(version[0]) || !isNumeric(version[1]) || !isNumeric(version[2])
            || version[0] < 1 || version[1] <= 0 || version[2] < 0) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        const valves = version[1].toString().split('');
        if (valves.length !== 2 || parseInt(valves[0]) + parseInt(valves[1]) > 2 ) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        const sensors = version[2].toString().split('');
        if ((sensors.length !== 1 && sensors.length !== 9) || (sensors.length === 1 && sensors[0] !== '0')) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        const allSensors = ["soilN", "soilP", "soilK", "soilPh", "soilEc", "soilTemp", "soilMoisture", "airTemp", "airHumidity"];
        const sensorsList = allSensors.filter((_, index) => sensors[index] === '1');

        await ControlUnits.create({_id: serialNumber, attributes, firmwareVersion, sensorsList})
            .then(() => {
                res.status(200).json({
                    status: "success",
                    error: "",
                    message: {
                        info: req.i18n.t('iot.registered', {serialNumber})
                    }
                });
            })
            .catch((err) => {
                if (err.toString().includes('duplicate key error')) {
                    res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.registeredSerial'),
                        message: {}
                    });
                }
                else {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                }
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const preConfigureControlUnit = async (req, res) => {
    try {
        const {serialNumber, deviceId, config} = await req.body;

        if (serialNumber === undefined || deviceId === undefined || config === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await ControlUnits.findOne({_id: serialNumber}, {_id: 1, firmwareVersion: 1})
            .then(async (controlUnit) => {
                if (!controlUnit) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                const versionParts = controlUnit.firmwareVersion.toString().split('.');
                const solenoidCount = parseInt(versionParts[1].toString().split('')[0]);
                const relayCount = parseInt(versionParts[1].toString().split('')[1]);
                const sensorsCluster = versionParts[2].toString().split('');

                if (solenoidCount === 1 || solenoidCount === 2) {
                    if (config.solenoid1Pin1 === undefined || config.solenoid1Pin2 === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingSolenoid1Pin'),
                            message: {}
                        });
                    }

                    if (config.valveType === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingValveType'),
                            message: {}
                        });
                    }

                    if (!['SOLENOID', 'BALL'].includes(config.valveType.toString().toUpperCase())) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.invalidValveType'),
                            message: {}
                        });
                    }
                    else {
                        config.valveType = config.valveType.toString().toUpperCase();
                    }

                    if (config.pulseDuration === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingPulseDuration'),
                            message: {}
                        });
                    }

                    if (config.valveType === 'SOLENOID' && (!isNumeric(config.pulseDuration) || config.pulseDuration < 50 || config.pulseDuration > 200)) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.invalidSolenoidPulseDuration'),
                            message: {}
                        });
                    }

                    if (config.valveType === 'BALL' && (!isNumeric(config.pulseDuration) || config.pulseDuration < 4000 || config.pulseDuration > 20000)) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.invalidBallPulseDuration'),
                            message: {}
                        });
                    }
                }

                if (solenoidCount === 2) {
                    if (config.solenoid2Pin1 === undefined || config.solenoid2Pin2 === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingSolenoid2Pin'),
                            message: {}
                        });
                    }
                }

                if (relayCount === 1 || relayCount === 2) {
                    if (config.relay1Pin === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingRelay1Pin'),
                            message: {}
                        });
                    }
                }
                if (relayCount === 2) {
                    if (config.relay2Pin === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingRelay2Pin'),
                            message: {}
                        });
                    }
                }

                if (sensorsCluster.length === 9) {
                    const isNpkSensor = sensorsCluster.slice(0, 7).reduce((acc, num) => acc + num, 0) > 0;
                    const isTempSensor = sensorsCluster.slice(7).reduce((acc, num) => acc + num, 0) > 0;

                    if (isNpkSensor && config.npkRs485PowerPin === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingNpkRs485PowerPin'),
                            message: {}
                        });
                    }

                    if (isTempSensor && config.dhtPowerPin === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingDhtPowerPin'),
                            message: {}
                        });
                    }

                    if (isNpkSensor && (config.rx1Pin === undefined || config.tx1Pin === undefined)) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingRx1Tx1Pin'),
                            message: {}
                        });
                    }

                    if (isTempSensor && config.dhtPin === undefined) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.missingDhtPin'),
                            message: {}
                        });
                    }
                }

                const valueToKeysMap = {};
                const duplicates = {};
                const nonPinKeys = ['valveType', 'pulseDuration'];
                // Map each pin value to all property keys using it
                for (const [key, value] of Object.entries(config)) {
                    if (nonPinKeys.includes(key)) continue;
                    if (!valueToKeysMap[value]) {
                        valueToKeysMap[value] = [];
                    }
                    valueToKeysMap[value].push(key);
                }
                // Filter out values that are assigned to more than one key
                for (const [value, keys] of Object.entries(valueToKeysMap)) {
                    if (keys.length > 1) {
                        duplicates[value] = keys;
                    }
                }
                if (Object.keys(duplicates).length > 0) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.pinDuplicates'),
                        message: {}
                    });
                }

                await Devices.findOne({_id: deviceId}, {_id: 1, isTerminated: 1, controlUnitId: 1})
                    .then(async (device) => {
                        if (!device) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.notCorrect'),
                                message: {}
                            });
                        }

                        if (device.isTerminated) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.terminatedDevice'),
                                message: {}
                            });
                        }

                        if (device.controlUnitId !== undefined && device.controlUnitId !== serialNumber) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.usedDevice'),
                                message: {}
                            });
                        }

                        device.controlUnitId = serialNumber;
                        await device.save()
                            .then(async () => {
                                await ControlUnits.updateOne({_id: serialNumber}, {deviceId, config})
                                    .then(() => {
                                        res.status(200).json({
                                            status: "success",
                                            error: "",
                                            message: {}
                                        });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const configureControlUnit = async (req, res) => {
    try {
        const {serialNumber} = await req.body;

        if (serialNumber === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await ControlUnits.findOne({_id: serialNumber}, {deviceId: 1, config: 1})
            .then(async (controlUnit) => {
                if (!controlUnit) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.incorrectSerial'),
                        message: {}
                    });
                }

                if (controlUnit.deviceId === undefined) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPreConfiguredCU'),
                        message: {}
                    });
                }

                await Devices.findOne({_id: controlUnit.deviceId}, {secretKey: 1})
                    .then(async (device) => {
                        await ControlUnits.updateOne({_id: serialNumber}, {isConfigured: true})
                            .then(() => {
                                res.status(200).json({
                                    status: "success",
                                    error: "",
                                    message: {
                                        deviceId: controlUnit.deviceId,
                                        secretKey: device.secretKey,
                                        config: controlUnit.config,
                                        info: req.i18n.t('iot.configured'),
                                    }
                                });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const addDevice = async (req, res) => {
    try {
        const {deviceId, secretKey, thingId} = await req.body;

        if (deviceId === undefined || secretKey === undefined || thingId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Devices.create({_id: deviceId, secretKey, thingId})
            .then(() => {
                res.status(200).json({
                    status: "success",
                    error: "",
                    message: {}
                });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const updateGadgetGPS = async (req, res) => {
    try {
        const {gadgetId, gps, user: {id: userID}} = await req.body;

        if (gadgetId === undefined || gps === undefined || gps.lat === undefined || gps.long === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        if (!isFloat(gps.lat) || !isFloat(gps.long)) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let siteId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            siteId = site.id;
                        }
                    });
                });

                user.sites.map((site) => {
                    if (site.id === siteId && site.isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }
                });

                await Users.updateOne({'sites.gadgets.id': gadgetId},
                    {$set: {'sites.$.gadgets.$[inner].gps': gps}},
                    {arrayFilters: [{'inner.id': gadgetId}]})
                    .then(() => {
                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {}
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const updateGadgetCrop = async (req, res) => {
    try {
        const {gadgetId, crop, user: {id: userID}} = await req.body;

        if (gadgetId === undefined || crop === undefined || crop.name === undefined || crop.growthStage === undefined || crop.soilType === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        if (!isNumeric(crop.growthStage) || crop.growthStage < 0 || crop.growthStage > 6
            || !isNumeric(crop.soilType) || crop.soilType < 0 || crop.soilType > 6) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let siteId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            siteId = site.id;
                        }
                    });
                });

                user.sites.map((site) => {
                    if (site.id === siteId && site.isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }
                });

                let previousCrop;
                user.sites.forEach((site) => {
                    site.gadgets.forEach((gadget) => {
                        if (gadget.id === gadgetId) previousCrop = gadget.crop;
                    });
                });

                await Users.updateOne({'sites.gadgets.id': gadgetId},
                    {$set: {'sites.$.gadgets.$[inner].crop': crop}},
                    {arrayFilters: [{'inner.id': gadgetId}]})
                    .then(() => {
                        // A new crop name, growth stage or soil type re-plans the irrigation of an AI-enabled gadget (see ai/triggers.js)
                        require('../ai/triggers').onCropChanged({gadgetId, before: previousCrop, after: crop});
                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {}
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const updateGadgetIrrigation = async (req, res) => {
    try {
        const {gadgetId, irrigation, user: {id: userID}} = await req.body;

        if (gadgetId === undefined || irrigation === undefined || irrigation.emitter === undefined || irrigation.emitter.emitterType === undefined
            || irrigation.emitter.count === undefined || irrigation.pipeSizeInInch === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        if (!isNumeric(irrigation.emitter.count) || irrigation.emitter.count < 1 || irrigation.emitter.count > 1000
            || !isFloat(irrigation.pipeSizeInInch) || ![0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3.0, 4].includes(irrigation.pipeSizeInInch)) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.invalidDataType'),
                message: {}
            });
        }

        if (irrigation.emitter.emitterType === 6) {
            if (irrigation.emitter.literPerHourRate === undefined) {
                return res.status(400).json({
                    status: "failed",
                    error: req.i18n.t('iot.notComplete'),
                    message: {}
                });
            }
            else {
                if (!isFloat(irrigation.emitter.literPerHourRate) || irrigation.emitter.literPerHourRate < 0.5 || irrigation.emitter.literPerHourRate > 250) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.invalidDataType'),
                        message: {}
                    });
                }
            }
        }
        else {
            const matchedEmitter = emitterTypes.find((item) => item.emitterType === irrigation.emitter.emitterType);
            irrigation.emitter.literPerHourRate = matchedEmitter.literPerHourRate;
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let siteId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            siteId = site.id;
                        }
                    });
                });

                user.sites.map((site) => {
                    if (site.id === siteId && site.isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }
                });

                let previousIrrigation;
                user.sites.forEach((site) => site.gadgets.forEach((gadget) => {
                    if (gadget.id === gadgetId) previousIrrigation = gadget.irrigation;
                }));

                await Users.updateOne({'sites.gadgets.id': gadgetId},
                    {$set: {'sites.$.gadgets.$[inner].irrigation': irrigation}},
                    {arrayFilters: [{'inner.id': gadgetId}]})
                    .then(() => {
                        require('../ai/triggers').onIrrigationChanged({gadgetId, before: previousIrrigation, after: irrigation});
                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {}
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const addGadget = async (req, res) => {
    try {
        const {name, siteId, serialNumber} = await req.body;

        if (name === undefined || siteId === undefined || serialNumber === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.id': siteId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                await ControlUnits.findOne({_id: serialNumber}, {deviceId: 1, isConfigured: 1})
                    .then(async (controlUnit) => {
                        if (!controlUnit) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.notCorrect'),
                                message: {}
                            });
                        }

                        const deviceId = controlUnit.deviceId;
                        if (deviceId === undefined) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.notPreConfiguredCU'),
                                message: {}
                            });
                        }

                        if (!controlUnit.isConfigured) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.notConfiguredCU'),
                                message: {}
                            });
                        }

                        let duplicate;
                        user.sites.map((site) => {
                            if (site.id === siteId) {
                                const gadgetsSet = new Set();
                                site.gadgets.map((gadget) => {
                                    const gadgetString = gadget.name.toString();
                                    gadgetsSet.add(gadgetString);
                                });
                                const count = gadgetsSet.size;
                                const newGadgetString = name.toString();
                                gadgetsSet.add(newGadgetString);
                                const newCount = gadgetsSet.size;
                                duplicate = count === newCount;
                            }
                        });

                        if (duplicate) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.duplicated'),
                                message: {}
                            });
                        }

                        await Devices.findOne({_id: deviceId}, {userID: 1, siteId: 1})
                            .then(async (device) => {
                                if (!device) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.notCorrect'),
                                        message: {}
                                    });
                                }

                                if (device.siteId !== undefined) {
                                    return res.status(401).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.occupied'),
                                        message: {}
                                    });
                                }

                                await Devices.updateOne({_id: deviceId}, {userID: user._id, siteId})
                                    .then(() => {
                                        user.sites.map(async (site) => {
                                            if (site.id === siteId) {
                                                const gadget = {id: generateUUID(), name, serialNumber, deviceId};
                                                site.gadgets.push(gadget);

                                                await user.save()
                                                    .then(() => {
                                                        Variables.updateMany({deviceId}, {userID: user._id})
                                                            .then(() => {
                                                                res.status(200).json({
                                                                    status: "success",
                                                                    error: "",
                                                                    message: {
                                                                        gadgetId: gadget.id
                                                                    }
                                                                });
                                                            })
                                                            .catch((err) => {
                                                                return res.status(500).json({
                                                                    status: "failed",
                                                                    error: req.i18n.t('general.internalError'),
                                                                    message: {
                                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                                    }
                                                                });
                                                            });
                                                    })
                                                    .catch((err) => {
                                                        return res.status(500).json({
                                                            status: "failed",
                                                            error: req.i18n.t('general.internalError'),
                                                            message: {
                                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                            }
                                                        });
                                                    });
                                            }
                                        });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });

                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });

            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const renameGadget = async (req, res) => {
    try {
        const {gadgetId, newName, user: {id: userID}} = await req.body;

        if (newName === undefined || gadgetId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let siteId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            siteId = site.id;
                        }
                    });
                });

                let duplicate;
                let isTerminated = false;
                user.sites.map((site) => {
                    if (site.id === siteId) {
                        const gadgetsSet = new Set();
                        site.gadgets.map((gadget) => {
                            const gadgetString =  gadget.name.toString();
                            gadgetsSet.add(gadgetString);
                        });
                        const count = gadgetsSet.size;
                        const newGadgetString =  newName.toString();
                        gadgetsSet.add(newGadgetString);
                        const newCount = gadgetsSet.size;
                        duplicate = count === newCount;

                        if (site.isTerminated) {
                            isTerminated = true;
                        }
                    }
                });

                if (isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedSite'),
                        message: {}
                    });
                }

                if (duplicate) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.duplicated'),
                        message: {}
                    });
                }

                await Users.updateOne({'sites.gadgets.id': gadgetId},
                    {$set: {'sites.$.gadgets.$[inner].name': newName}},
                    {arrayFilters: [{'inner.id': gadgetId}]})
                    .then(() => {
                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {}
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const addVariable = async (req, res) => {
    try {
        const {variableId, name, type, deviceId} = await req.body;
        let variableValue;

        if (variableId === undefined || name === undefined || type === undefined || deviceId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        let category = "";
        if (VARIABLE_CATEGORIES.SENSORS.includes(name)) {
            category = "SENSORS";
        }
        else if (VARIABLE_CATEGORIES.READINGS.includes(name)) {
            category = "READINGS";
        }
        else if (VARIABLE_CATEGORIES.VALVES.includes(name)) {
            category = "VALVES";
        }
        else if (VARIABLE_CATEGORIES.IRRIGATION.includes(name)) {
            category = "IRRIGATION";
        }
        else if (VARIABLE_CATEGORIES.INDICATORS.includes(name)) {
            category = "INDICATORS";
        }
        else if (VARIABLE_CATEGORIES.SYSTEM.includes(name)) {
            category = "SYSTEM";
        }
        else if (VARIABLE_CATEGORIES.SETTINGS.includes(name)) {
            category = "SETTINGS";
        }

        if (category === "") {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notCorrect'),
                message: {}
            });
        }

        if (!['integer', 'float', 'string', 'boolean', 'schedule'].includes(type.toString().toLowerCase())) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notCorrect'),
                message: {}
            });
        }

        Devices.findOne({'_id': deviceId}, {thingId: 1, userID: 1})
            .then(async (device) => {
                if (!device) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                // The gadget's own time zone (its gmtZone variable); Africa/Cairo until that variable exists
                const zoneVariable = await Variables.findOne({deviceId, name: 'gmtZone'}, {value: 1}).lean();
                const deviceTimeZone = zoneVariable && zoneVariable.value && isValidCity(zoneVariable.value)
                    ? zoneVariable.value
                    : 'Africa/Cairo';

                switch (type.toString().toLowerCase()) {
                    case 'schedule':
                        if (name === 'sensorScheduler1') {
                            // Default sensor schedule: one reading every day at 00:00 local time of the gadget
                            const tzOffset = getTimeZoneOffset(deviceTimeZone);
                            const localNow = new Date(Date.now() + tzOffset * 3600 * 1000);
                            const localMidnight = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) / 1000;

                            variableValue = {
                                frm: localMidnight - tzOffset * 3600,   // stored in Mongo like the app does; the offset is added only when publishing
                                to: 0,                                  // never ends
                                len: 10,
                                msk: createScheduleMask('day')
                            };
                        }
                        else {
                            variableValue = null;
                        }
                        break;

                    case 'integer':
                        if (name === 'pulseDuration') {
                            const controlUnit = await ControlUnits.findOne({deviceId}, {config: 1});
                            if (!controlUnit || controlUnit.config.pulseDuration === undefined) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.notListedPulseDuration'),
                                    message: {}
                                });
                            }
                            else {
                                variableValue = controlUnit.config.pulseDuration;
                            }
                        }
                        else {
                            variableValue = 0;
                        }
                        break;

                    case 'float':
                        variableValue = 0.0;
                        break;

                    case 'string':
                        if (name === 'gmtZone') {
                            variableValue = getTimeZoneOffset('Africa/Cairo');
                        }
                        else if (name === 'valveType') {
                            const controlUnit = await ControlUnits.findOne({deviceId}, {config: 1});
                            if (!controlUnit || controlUnit.config.valveType === undefined) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.notListedValveType'),
                                    message: {}
                                });
                            }
                            else {
                                variableValue = controlUnit.config.valveType;
                            }
                        }
                        else {
                            variableValue = '';
                        }
                        break;

                    case 'boolean':
                        switch (name) {
                            case 'solenoid1State':
                            case 'solenoid2State':
                            case 'npkState':
                            case 'dhtState':
                            case 'espRestart':
                            case 'isOnline':
                            case 'isTerminated':
                            case 'deepSleepMode':
                            case 'isAiEnabled':
                                variableValue = false;
                                break;

                            case 'solenoid1Manual':
                            case 'solenoid2Manual':
                            case 'isActive':
                                variableValue = true;
                                break;

                        }
                        break;
                }

                const variableData = {
                    _id: variableId,
                    name,
                    type,
                    category,
                    value: variableValue,
                    deviceId,
                    thingId: device.thingId,
                    userID: device.userID,
                    updatedAt: new Date()
                };

                if (variableValue === null) {
                    await Variables.create(variableData)
                        .then(() => {
                            res.status(200).json({
                                status: "success",
                                error: "",
                                message: {}
                            });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                }
                else {
                    await connectClient()
                        .then((cloudApi) => {
                            // Schedules are stored in Mongo without the time zone offset; Arduino Cloud gets it added (same rule as updateVariable)
                            const propertyValue = {
                                value: type.toString().toLowerCase() === 'schedule'
                                    ? {...variableValue, frm: variableValue.frm + getTimeZoneOffset(deviceTimeZone) * 3600}
                                    : variableValue
                            };
                            cloudApi.propertiesV2Publish(device.thingId, variableId, propertyValue)
                                .then(async () => {
                                    if (name === 'gmtZone') variableData.value = 'Africa/Cairo';
                                    await Variables.create(variableData)
                                        .then(() => {
                                            res.status(200).json({
                                                status: "success",
                                                error: "",
                                                message: {}
                                            });
                                        })
                                        .catch((err) => {
                                            res.status(500).json({
                                                status: "failed",
                                                error: req.i18n.t('general.internalError'),
                                                message: {
                                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                }
                                            });
                                        });
                                })
                                .catch((err) => {
                                    res.status(500).json({
                                        status: "failed",
                                        error: req.i18n.t('general.internalError'),
                                        message: {
                                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                        }
                                    });
                                });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                }

            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const updateVariable = async (req, res) => {
    try {
        const {variableId, value, user: {id: userID, role}} = await req.body;
        let variableName, variableType, variableValue;

        if (variableId === undefined || value === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Variables.findOne({_id: variableId})
            .then(async (variable) => {
                if (!variable) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }
                else {
                    if (role !== 'ADMIN' && variable.userID !== userID) {
                        return res.status(401).json({
                            status: "failed",
                            error: req.i18n.t('iot.notPermitted'),
                            message: {}
                        });
                    }

                    variableName = variable.name;
                    variableType = variable.type.toString().toLowerCase();

                    switch (variableType) {
                        case 'schedule':
                            let msk;
                            const repeatEvery = ['does not repeat', 'hour', 'day', 'week', 'month', 'year'];
                            if (value === null) {
                                variableValue = null;
                            }
                            else if (value.frm === undefined || !isNumeric(value.frm) || value.len === undefined || !isNumeric(value.len)
                                || value.repeatEvery === undefined || !repeatEvery.includes(value.repeatEvery.toString().toLowerCase())) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.invalidDataType'),
                                    message: {}
                                });
                            }
                            else {
                                switch (value.repeatEvery.toString().toLowerCase()) {
                                    case 'does not repeat':
                                        msk = createScheduleMask('does not repeat');
                                        if (msk === -1) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        variableValue = {
                                            frm: value.frm,
                                            to: 0,
                                            len: value.len,
                                            msk
                                        };
                                        break;

                                    case 'hour':
                                    case 'day':
                                        if (value.to === undefined || !isNumeric(value.to)) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        msk = createScheduleMask(value.repeatEvery.toString().toLocaleLowerCase());
                                        if (msk === -1) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        variableValue = {
                                            frm: value.frm,
                                            to: value.to,
                                            len: value.len,
                                            msk
                                        };
                                        break;

                                    case 'week':
                                        if (value.to === undefined || !isNumeric(value.to) || value.selectedDays === undefined
                                            || !Array.isArray(value.selectedDays) || value.selectedDays.length === 0) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        msk = createScheduleMask('week', 1, value.selectedDays);
                                        if (msk === -1) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        variableValue = {
                                            frm: value.frm,
                                            to: value.to,
                                            len: value.len,
                                            msk
                                        };
                                        break;

                                    case 'month':
                                        if (value.to === undefined || !isNumeric(value.to) || value.dayOfMonth === undefined) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        msk = createScheduleMask('month', 1, null, value.dayOfMonth);
                                        if (msk === -1) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        variableValue = {
                                            frm: value.frm,
                                            to: value.to,
                                            len: value.len,
                                            msk
                                        };
                                        break;

                                    case 'year':
                                        if (value.to === undefined || !isNumeric(value.to)
                                            || value.month === undefined || value.dayOfMonth === undefined) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        msk = createScheduleMask('year', 1, null, value.dayOfMonth, value.month);
                                        if (msk === -1) {
                                            return res.status(400).json({
                                                status: "failed",
                                                error: req.i18n.t('iot.invalidDataType'),
                                                message: {}
                                            });
                                        }
                                        variableValue = {
                                            frm: value.frm,
                                            to: value.to,
                                            len: value.len,
                                            msk
                                        };
                                        break;
                                }
                            }
                            break;

                        case 'integer':
                            if (value === undefined || !isNumeric(value)) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.invalidDataType'),
                                    message: {}
                                });
                            }
                            if (variable.name === 'pulseDuration') {
                                const valveTypeVariable = await Variables.findOne({deviceId: variable.deviceId, name: 'valveType'});
                                if (!valveTypeVariable) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.noValveTypeVariable'),
                                        message: {}
                                    });
                                }
                                const valveType = valveTypeVariable.value;
                                if (valveType === 'SOLENOID' && (value < 50 || value > 200)) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.invalidSolenoidPulseDuration'),
                                        message: {}
                                    });
                                }
                                else if (valveType === 'BALL' && (value < 4000 || value > 20000)) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.invalidBallPulseDuration'),
                                        message: {}
                                    });
                                }
                            }

                            variableValue = Number(value);
                            break;

                        case 'float':
                            if (value === undefined || (!isFloat(value) && !isNumeric(value))) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.invalidDataType'),
                                    message: {}
                                });
                            }
                            variableValue = Number(value);
                            break;

                        case 'string':
                            if (value === undefined) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.invalidDataType'),
                                    message: {}
                                });
                            }
                            if (variableName === 'gmtZone') {
                                const validCity = isValidCity(value);
                                if (!validCity) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.invalidDataType'),
                                        message: {}
                                    });
                                }
                                else {
                                    variableValue = getTimeZoneOffset(value);
                                }
                            }
                            else if (variableName === 'valveType') {
                                if (!['SOLENOID', 'BALL'].includes(value.toString().toUpperCase())) {
                                    return res.status(400).json({
                                        status: "failed",
                                        error: req.i18n.t('iot.invalidValveType'),
                                        message: {}
                                    });
                                }
                                else {
                                    variableValue = value.toString().toUpperCase();
                                }
                            }
                            else {
                                variableValue = value;
                            }
                            break;

                        case 'boolean':
                            if (!['true', 'false'].includes(value.toString().toLowerCase())) {
                                return res.status(400).json({
                                    status: "failed",
                                    error: req.i18n.t('iot.invalidDataType'),
                                    message: {}
                                });
                            }
                            variableValue = value.toString().toLowerCase() === 'true';
                            break;
                    }

                    // AI Enablement needs soilMoisture readings on each of the last 3 days (see ai/readings.js)
                    if (variableName === 'isAiEnabled' && variableValue === true && variable.value !== true) {
                        const {checkAiReadiness} = require('../ai/triggers');
                        const readiness = await checkAiReadiness(variable.deviceId);
                        if (!readiness.ok) {
                            return res.status(400).json({
                                status: "failed",
                                error: req.i18n.t('iot.aiNeedsReadings'),
                                message: {}
                            });
                        }
                    }

                    const propertyValue = {
                        value: variableValue
                    };

                    Variables.findOne({deviceId: variable.deviceId, name: 'gmtZone'})
                        .then(async (timeZoneVariable) => {
                            // Falls back to Africa/Cairo when the gadget has no gmtZone variable yet
                            const timeZoneOffset = getTimeZoneOffset(
                                timeZoneVariable && timeZoneVariable.value && isValidCity(timeZoneVariable.value) ? timeZoneVariable.value : 'Africa/Cairo'
                            );

                            /* Uncomment the following 3 lines and comment the 4th one when Arduino Cloud subscription is expired*/
                            // await Promise.resolve({
                            //     propertiesV2Publish: () => Promise.resolve()
                            // })
                            // A valve command from the app in manual mode must be confirmed by the device's echo (see pendingCommands.js)
                            let pendingSentAt = null;
                            if (variableName === 'solenoid1State') {
                                const manualVariable = await Variables.findOne({deviceId: variable.deviceId, name: 'solenoid1Manual'}, {value: 1}).lean();
                                if (manualVariable && manualVariable.value === true) {
                                    pendingSentAt = await startPendingCommand(variable, variableValue);
                                }
                            }
                            const previousValue = variable.value;
                            await connectClient()
                                .then((cloudApi) => {
                                    if (variableType === 'schedule') {
                                        if (value !== null) {
                                            propertyValue.value.frm += timeZoneOffset * 3600;
                                            if (propertyValue.value.to !== 0) {
                                                propertyValue.value.to += timeZoneOffset * 3600;
                                            }
                                        }
                                        else {
                                            propertyValue.value = {};
                                            propertyValue.value.frm = 0;
                                            propertyValue.value.len = 0;
                                            propertyValue.value.to = 0;
                                            propertyValue.value.msk = 0;
                                        }
                                    }
                                    cloudApi.propertiesV2Publish(variable.thingId, variableId, propertyValue)
                                        .then(() => {
                                            if (pendingSentAt) {
                                                watchPendingCommand(variable, pendingSentAt, () => connectClient()
                                                    .then((api) => api.propertiesV2Publish(variable.thingId, variableId, {value: previousValue})));
                                            }
                                            if (variableType === 'schedule' && value !== null) {
                                                propertyValue.value.frm -= timeZoneOffset * 3600;
                                                if (propertyValue.value.to !== 0) {
                                                    propertyValue.value.to -= timeZoneOffset * 3600;
                                                }
                                            }
                                            if (variableName === 'gmtZone') variableValue = value;
                                            Variables.updateOne({_id: variableId}, {
                                                value: variableValue,
                                                updatedAt: new Date()
                                            })
                                                .then(() => {
                                                    // Enabling AI runs Mission 1 right away, in the background (see ai/triggers.js)
                                                    if (variableName === 'isAiEnabled' && variableValue === true && previousValue !== true) {
                                                        require('../ai/triggers').onAiEnabled(variable.deviceId);
                                                    }
                                                    return res.status(200).json({
                                                        status: "success",
                                                        error: "",
                                                        message: {}
                                                    });
                                                })
                                                .catch((err) => {
                                                    res.status(500).json({
                                                        status: "failed",
                                                        error: req.i18n.t('general.internalError'),
                                                        message: {
                                                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                        }
                                                    });
                                                });
                                        })
                                        .catch((err) => {
                                            console.log(err);
                                            if (pendingSentAt) cancelPendingCommand(variableId).catch(() => {});
                                            res.status(500).json({
                                                status: "failed",
                                                error: req.i18n.t('general.internalError'),
                                                message: {
                                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                }
                                            });
                                        });
                                })
                                .catch((err) => {
                                    if (pendingSentAt) cancelPendingCommand(variableId).catch(() => {});
                                    res.status(500).json({
                                        status: "failed",
                                        error: req.i18n.t('general.internalError'),
                                        message: {
                                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                        }
                                    });
                                });
                        })
                        .catch((err) => {
                            res.status(500).json({
                                status: "failed",
                                error: req.i18n.t('general.internalError'),
                                message: {
                                    info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                }
                            });
                        });
                }
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const activateSite = async (req, res) => {
    try {
        const {siteId} = await req.body;

        if (siteId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.id': siteId}, {sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                const devicesSet = new Set;
                let isActive = false;
                let isTerminated = false;
                user.sites.map((site) => {
                    if (site.id === siteId) {
                        if (site.isActive) {
                            isActive = true;
                        }
                        else {
                            if (site.isTerminated) {
                                isTerminated = true;
                            }
                            else {
                                site.gadgets.map((gadget) => {
                                    devicesSet.add(gadget.deviceId);
                                });                            }
                        }
                    }
                });
                if (isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedSite'),
                        message: {}
                    });
                }

                if (isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.activatedSite'),
                        message: {}
                    });
                }

                await Users.updateOne({'sites.id': siteId}, {'sites.$.isActive' : true, 'sites.$.activatedAt' : new Date()})
                    .then(async () => {
                        const devices = [...devicesSet];
                        Devices.updateMany({_id: devices}, {isActive: true})
                            .then( () => {
                                Variables.find({deviceId: devices, name: 'isActive'}, {_id: 1, thingId: 1, value: 1})
                                    .then(async (variables) => {
                                        await Variables.updateMany({deviceId: devices, name: 'isActive'}, {value: true})
                                            .then(async () => {
                                                await connectClient()
                                                    .then(async (cloudApi) => {
                                                        for (let i = 0; i < variables.length; i++) {
                                                            const thingId = variables[i].thingId;
                                                            const variableId = variables[i]._id;
                                                            const propertyValue = {
                                                                value: true
                                                            };
                                                            await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);
                                                        }

                                                        res.status(200).json({
                                                            status: "success",
                                                            error: "",
                                                            message: {}
                                                        });
                                                    })
                                                    .catch((err) => {
                                                        res.status(500).json({
                                                            status: "failed",
                                                            error: req.i18n.t('general.internalError'),
                                                            message: {
                                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                            }
                                                        });
                                                    });
                                            })
                                            .catch((err) => {
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const deactivateSite = async (req, res) => {
    try {
        const {siteId} = await req.body;

        if (siteId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.id': siteId}, {sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                const deviceIdSet = new Set;
                let isActive = true;
                let isTerminated = false;
                user.sites.map((site) => {
                    if (site.id === siteId) {
                        if (!site.isActive) {
                            isActive = false;
                            if (site.isTerminated) {
                                isTerminated = true;
                            }
                        }
                        else {
                            site.gadgets.map((gadget) => {
                                deviceIdSet.add(gadget.deviceId);
                            });
                        }
                    }
                });
                if (isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedSite'),
                        message: {}
                    });
                }

                if (!isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.deactivatedSite'),
                        message: {}
                    });
                }

                await Users.updateOne({'sites.id': siteId}, {'sites.$.isActive' : false, 'sites.$.deactivatedAt' : new Date()})
                    .then(async () => {
                        const devices = [...deviceIdSet];
                        await Devices.updateMany({_id: devices}, {isActive: false})
                            .then( () => {
                                Variables.find({deviceId: devices, name: 'isActive'}, {_id: 1, thingId: 1, value: 1})
                                    .then(async (variables) => {
                                        await Variables.updateMany({deviceId: devices, name: 'isActive'}, {value: false})
                                            .then(async () => {
                                                await connectClient()
                                                    .then(async (cloudApi) => {
                                                        for (let i = 0; i < variables.length; i++) {
                                                            const thingId = variables[i].thingId;
                                                            const variableId = variables[i]._id;
                                                            const propertyValue = {
                                                                value: false
                                                            };
                                                            await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);
                                                        }

                                                        res.status(200).json({
                                                            status: "success",
                                                            error: "",
                                                            message: {}
                                                        });
                                                    })
                                                    .catch((err) => {
                                                        res.status(500).json({
                                                            status: "failed",
                                                            error: req.i18n.t('general.internalError'),
                                                            message: {
                                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                            }
                                                        });
                                                    });
                                            })
                                            .catch((err) => {
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const terminateSite = async (req, res) => {
    try {
        const {siteId} = await req.body;

        if (siteId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.id': siteId}, {sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                const deviceIdSet = new Set;
                let isTerminated = false;
                let isActive = false;
                user.sites.map((site) => {
                    if (site.id === siteId) {
                        if (site.isTerminated) {
                            isTerminated = true;
                        }
                        else if (site.isActive) {
                            isActive = true;
                        }
                        else {
                            site.gadgets.map((gadget) => {
                                deviceIdSet.add(gadget.deviceId);
                            });
                        }
                    }
                });
                if (isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedSite'),
                        message: {}
                    });
                }
                if (isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.activeSite'),
                        message: {}
                    });
                }

                const siteUpdate = {'sites.$.isTerminated' : true, 'sites.$.terminatedAt' : new Date()}
                await Users.updateOne({'sites.id': siteId}, siteUpdate)
                    .then(async () => {
                        const devices = [...deviceIdSet];
                        await Devices.updateMany({_id: devices}, {isTerminated: true})
                            .then( () => {
                                Variables.find({deviceId: devices, name: 'isTerminated'}, {_id: 1, thingId: 1, value: 1})
                                    .then(async (variables) => {
                                        await Variables.updateMany({deviceId: devices, name: 'isTerminated'}, {value: true})
                                            .then(async () => {
                                                await connectClient()
                                                    .then(async (cloudApi) => {
                                                        for (let i = 0; i < variables.length; i++) {
                                                            const thingId = variables[i].thingId;
                                                            const variableId = variables[i]._id;
                                                            const propertyValue = {
                                                                value: true
                                                            };
                                                            await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);
                                                        }

                                                        res.status(200).json({
                                                            status: "success",
                                                            error: "",
                                                            message: {}
                                                        });
                                                    })
                                                    .catch((err) => {
                                                        res.status(500).json({
                                                            status: "failed",
                                                            error: req.i18n.t('general.internalError'),
                                                            message: {
                                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                            }
                                                        });
                                                    });
                                            })
                                            .catch((err) => {
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const activateDevice = async (req, res) => {
    try {
        const {deviceId} = await req.body;

        if (deviceId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Devices.findOne({_id: deviceId}, {_id: 1, isActive: 1, isTerminated: 1, userID: 1})
            .then(async (device) => {
                if (!device) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (device.isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedDevice'),
                        message: {}
                    });
                }

                if (device.isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.activatedDevice'),
                        message: {}
                    });
                }

                if (device.userID === undefined) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notLinked'),
                        message: {}
                    });
                }

                Devices.updateOne({_id: device._id}, {isActive: true})
                    .then( () => {
                        Variables.findOne({deviceId: device._id, name: 'isActive'}, {_id: 1, thingId: 1, value: 1})
                            .then(async (variable) => {
                                await Variables.updateOne({deviceId: device._id, name: 'isActive'}, {value: true})
                                    .then(async () => {
                                        await connectClient()
                                            .then(async (cloudApi) => {
                                                const thingId = variable.thingId;
                                                const variableId = variable._id;
                                                const propertyValue = {
                                                    value: true
                                                };
                                                await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);

                                                res.status(200).json({
                                                    status: "success",
                                                    error: "",
                                                    message: {}
                                                });
                                            })
                                            .catch((err) => {
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const deactivateDevice = async (req, res) => {
    try {
        const {deviceId} = await req.body;

        if (deviceId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Devices.findOne({_id: deviceId}, {_id: 1, isActive: 1, isTerminated: 1})
            .then(async (device) => {
                if (!device) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (device.isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedDevice'),
                        message: {}
                    });
                }

                if (!device.isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.deactivatedDevice'),
                        message: {}
                    });
                }

                Devices.updateOne({_id: device._id}, {isActive: false})
                    .then( () => {
                        Variables.findOne({deviceId: device._id, name: 'isActive'}, {_id: 1, thingId: 1, value: 1})
                            .then(async (variable) => {
                                await Variables.updateOne({deviceId: device._id, name: 'isActive'}, {value: false})
                                    .then(async () => {
                                        await connectClient()
                                            .then(async (cloudApi) => {
                                                const thingId = variable.thingId;
                                                const variableId = variable._id;
                                                const propertyValue = {
                                                    value: false
                                                };
                                                await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);

                                                res.status(200).json({
                                                    status: "success",
                                                    error: "",
                                                    message: {}
                                                });
                                            })
                                            .catch((err) => {
                                                console.log(err)
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const terminateDevice = async (req, res) => {
    try {
        const {deviceId} = await req.body;

        if (deviceId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Devices.findOne({_id: deviceId}, {_id: 1, isActive: 1, isTerminated: 1})
            .then(async (device) => {
                if (!device) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (device.isTerminated) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.terminatedDevice'),
                        message: {}
                    });
                }

                if (device.isActive) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.activeDevice'),
                        message: {}
                    });
                }

                Devices.updateOne({_id: device._id}, {isTerminated: true})
                    .then( () => {
                        Variables.findOne({deviceId: device._id, name: 'isTerminated'}, {_id: 1, thingId: 1, value: 1})
                            .then(async (variable) => {
                                await Variables.updateOne({deviceId: device._id, name: 'isTerminated'}, {value: true})
                                    .then(async () => {
                                        await connectClient()
                                            .then(async (cloudApi) => {
                                                const thingId = variable.thingId;
                                                const variableId = variable._id;
                                                const propertyValue = {
                                                    value: true
                                                };
                                                await cloudApi.propertiesV2Publish(thingId, variableId, propertyValue);

                                                res.status(200).json({
                                                    status: "success",
                                                    error: "",
                                                    message: {}
                                                });
                                            })
                                            .catch((err) => {
                                                res.status(500).json({
                                                    status: "failed",
                                                    error: req.i18n.t('general.internalError'),
                                                    message: {
                                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                                    }
                                                });
                                            });
                                    })
                                    .catch((err) => {
                                        res.status(500).json({
                                            status: "failed",
                                            error: req.i18n.t('general.internalError'),
                                            message: {
                                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                            }
                                        });
                                    });
                            })
                            .catch((err) => {
                                res.status(500).json({
                                    status: "failed",
                                    error: req.i18n.t('general.internalError'),
                                    message: {
                                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                                    }
                                });
                            });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const getUserSites = async (req, res) => {
    try {
        let {targetUserID, user: {id: userID, role}} = await req.body;

        if (role === "ADMIN") {
            if (targetUserID === undefined) {
                return res.status(400).json({
                    status: "failed",
                    error: req.i18n.t('iot.notComplete'),
                    message: {}
                });
            }

            if (!targetUserID.match(/^[0-9a-fA-F]{24}$/)) {
                return res.status(400).json(
                    {
                        status: "failed",
                        error: req.i18n.t('iot.invalidDataType'),
                        message: {}
                    })
            }

            await Users.findOne({_id: targetUserID}, {sites: 1})
                .then((user) => {
                    if (!user) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.notCorrect'),
                            message: {}
                        });
                    }

                    const siteList = [];
                    let siteInfo = {};
                    user.sites.map((site) => {
                        siteInfo.id = site.id;
                        siteInfo.name = site.name;
                        siteInfo.isActive = site.isActive;
                        siteInfo.isTerminated = site.isTerminated;
                        siteInfo.createdAt = site.createdAt;
                        siteInfo.activatedAt = site.activatedAt;
                        siteInfo.deactivatedAt = site.deactivatedAt;
                        siteInfo.terminatedAt = site.terminatedAt;
                        siteInfo.numberOfGadgets = site.gadgets.length;

                        siteList.push(siteInfo);
                        siteInfo = {};
                    });

                    res.status(200).json({
                        status: "success",
                        error: "",
                        message: {
                            sites: siteList,
                        }
                    });

                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }

        else {
            await Users.findOne({_id: userID}, {sites: 1})
                .then((user) => {

                    const sites = user.sites;
                    const newSites = sites.map((site) => {
                        const newSite = {...site.toObject()};
                        newSite.createdAgo = timeAgo(site.createdAt, req.i18n.t('general.language'));
                        newSite.createdAgo = req.i18n.t('iot.timeAgo.created') + "\n" + newSite.createdAgo;

                        newSite.activatedAgo = timeAgo(site.activatedAt, req.i18n.t('general.language'));
                        newSite.activatedAgo = req.i18n.t('iot.timeAgo.activated') + "\n" + newSite.activatedAgo;

                        if (site.deactivatedAt !== undefined) {
                            newSite.deactivatedAgo = timeAgo(site.deactivatedAt, req.i18n.t('general.language'));
                            newSite.deactivatedAgo = req.i18n.t('iot.timeAgo.deactivated') + "\n" + newSite.deactivatedAgo;
                        }

                        if (site.terminatedAt !== undefined) {
                            newSite.terminatedAgo = timeAgo(site.terminatedAt, req.i18n.t('general.language'));
                            newSite.terminatedAgo = req.i18n.t('iot.timeAgo.terminated') + "\n" + newSite.terminatedAgo;
                        }

                        newSite.numberOfGadgets = site.gadgets.length;
                        delete newSite.gadgets;
                        return newSite;
                    });

                    res.status(200).json({
                        status: "success",
                        error: "",
                        message: {
                            sites: newSites,
                        }
                    });

                })
                .catch((err) => {
                    res.status(500).json({
                        status: "failed",
                        error: req.i18n.t('general.internalError'),
                        message: {
                            info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                        }
                    });
                });
        }
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const getSiteInfo = async (req, res) => {
    try {
        const {siteId, user: {id: userID, role}} = await req.body;

        if (siteId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.id': siteId}, {_id: 1, firstName: 1, lastName: 1, mobile: 1, 'sites.$': 1})
            .then((user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (role === 'USER') {
                    if (user._id.toString() !== userID) {
                        return res.status(401).json({
                            status: "failed",
                            error: req.i18n.t('iot.notPermitted'),
                            message: {}
                        });
                    }

                    let isTerminated = false;
                    user.sites.map((site) => {
                        if (site.id === siteId && site.isTerminated) {
                            isTerminated = true;
                        }
                    });
                    if (isTerminated) {
                        return res.status(400).json({
                            status: "failed",
                            error: req.i18n.t('iot.terminatedSite'),
                            message: {}
                        });
                    }
                }

                let userInfo = undefined;
                if (role === 'ADMIN') {
                    userInfo = {
                        name : `${user.firstName} ${user.lastName}`,
                        mobile: user.mobile.primary.number,
                    }
                }

                const deviceList = [];
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        deviceList.push(gadget.deviceId);
                    });
                });

                Variables.find({deviceId: deviceList}, {thingId: 0, userID: 0, __v: 0})
                    .then((variables) => {
                        const sites = user.sites.map((site) => {
                            const newSite = {...site.toObject()};
                            newSite.numberOfGadgets = site.gadgets.length;
                            newSite.gadgets = newSite.gadgets.map((gadget) => {
                                const requiredVariables = ['isActive', 'isTerminated', 'isOnline', 'batteryLevel', 'isAiEnabled'];
                                const filteredVariables = variables.filter((variable) => variable.deviceId === gadget.deviceId && requiredVariables.includes(variable.name));
                                const newGadget = { ...gadget, variables: filteredVariables.map((filteredVariable) => {
                                        const {deviceId, ...newFilteredVariable} = filteredVariable.toObject();
                                        newFilteredVariable.label = req.i18n.t(`iot.variableLabel.${filteredVariable.name}`);
                                        if (newFilteredVariable.updatedAt !== undefined) {
                                            newFilteredVariable.timeAgo = timeAgo(newFilteredVariable.updatedAt, req.i18n.t('general.language'));
                                        }
                                        switch (newFilteredVariable.name) {
                                            case "isTerminated":
                                                if (newFilteredVariable.value === true) {
                                                    newFilteredVariable.timeAgo = req.i18n.t('iot.timeAgo.terminated') + "\n" + newFilteredVariable.timeAgo;
                                                }
                                                break;

                                            case "isActive":
                                                if (newFilteredVariable.value === true) {
                                                    newFilteredVariable.timeAgo = req.i18n.t('iot.timeAgo.activated') + "\n" + newFilteredVariable.timeAgo;
                                                }
                                                else {
                                                    newFilteredVariable.timeAgo = req.i18n.t('iot.timeAgo.deactivated') + "\n" + newFilteredVariable.timeAgo;
                                                }
                                                break;

                                            case "isOnline":
                                                if (newFilteredVariable.value === true) {
                                                    newFilteredVariable.timeAgo = req.i18n.t('iot.timeAgo.online') + "\n" + newFilteredVariable.timeAgo;
                                                }
                                                else {
                                                    newFilteredVariable.timeAgo = req.i18n.t('iot.timeAgo.offline') + "\n" + newFilteredVariable.timeAgo;
                                                }
                                                break;
                                        }
                                        return newFilteredVariable;
                                    })};
                                const sensorsList = variables.filter((variable) => variable.deviceId === gadget.deviceId && variable.category === 'SENSORS');
                                newGadget.numberOfSensors = sensorsList.length;
                                const valvesList = variables.filter((variable) => variable.deviceId === gadget.deviceId && variable.category === 'VALVES');
                                newGadget.numberOfValves = valvesList.length;
                                if (role === 'USER') {
                                    delete newGadget.deviceId;
                                }
                                return newGadget;
                            });
                            return newSite;
                        });

                        const gadgets = sites[0].gadgets;
                        const siteInfo = {...sites[0], gadgets: undefined};

                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {
                                userInfo,
                                siteInfo,
                                gadgets
                            }
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const getGadgetInfo = async (req, res) => {
    try {
        const {gadgetId, user: {id: userID, role}} = await req.body;

        if (gadgetId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then((user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (role === 'USER' && user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let gadgetInfo = {};
                let deviceId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            deviceId = gadget.deviceId;
                            gadgetInfo = {...gadget.toObject()};
                            if (role === 'USER') {
                                gadgetInfo.deviceId = undefined;
                            }
                        }
                    });
                });

                Variables.find({deviceId}, {deviceId: 0, thingId: 0, userID: 0, __v: 0})
                    .lean()     // Doing the same as toObject() - return plain objects instead of documents
                    .then((variables) => {
                        variables.map((variable) => {
                            variable.label = req.i18n.t(`iot.variableLabel.${variable.name}`);

                            if (variable.updatedAt !== undefined) {
                                variable.timeAgo = timeAgo(variable.updatedAt, req.i18n.t('general.language'));
                            }

                            if (/^solenoid\dScheduler\d$/.test(variable.name) || variable.name === 'gmtZone') {
                                variable.timeAgo = req.i18n.t('iot.timeAgo.updated') + " " + variable.timeAgo;
                            }

                            if (/^solenoid\dState$/.test(variable.name)) {
                                if (variable.value === true) {
                                    variable.timeAgo = req.i18n.t('iot.timeAgo.opened') + " " + variable.timeAgo;
                                }
                                else {
                                    variable.timeAgo = req.i18n.t('iot.timeAgo.closed') + " " + variable.timeAgo;
                                }
                            }

                            if (/^solenoid\dManual$/.test(variable.name)) {
                                if (variable.value === true) {
                                    variable.timeAgo = req.i18n.t('iot.timeAgo.manual') + " " + variable.timeAgo;
                                }
                                else {
                                    variable.timeAgo = req.i18n.t('iot.timeAgo.automatic') + " " + variable.timeAgo;
                                }
                            }

                            switch (variable.name) {
                                case "isTerminated":
                                    if (variable.value === true) {
                                        variable.timeAgo = req.i18n.t('iot.timeAgo.terminated') + "\n" + variable.timeAgo;
                                    }
                                    break;

                                case "isActive":
                                    if (variable.value === true) {
                                        variable.timeAgo = req.i18n.t('iot.timeAgo.activated') + "\n" + variable.timeAgo;
                                    }
                                    else {
                                        variable.timeAgo = req.i18n.t('iot.timeAgo.deactivated') + "\n" + variable.timeAgo;
                                    }
                                    break;

                                case "isOnline":
                                    if (variable.value === true) {
                                        variable.timeAgo = req.i18n.t('iot.timeAgo.online') + "\n" + variable.timeAgo;
                                    }
                                    else {
                                        variable.timeAgo = req.i18n.t('iot.timeAgo.offline') + "\n" + variable.timeAgo;
                                    }
                                    break;
                            }
                        })
                        gadgetInfo.variables = variables;

                        const sensorsList = variables.filter((variable) => variable.category === 'SENSORS');
                        gadgetInfo.numberOfSensors = sensorsList.length;
                        const valvesList = variables.filter((variable) => variable.category === 'VALVES');
                        gadgetInfo.numberOfValves = valvesList.length;

                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {
                                gadgetInfo
                            }
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const getDeviceInfo = async (req, res) => {
    try {
        const {deviceId} = await req.body;

        if (deviceId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        await Devices.findOne({_id: deviceId})
            .then(async (device) => {
                if (!device) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                await Users.findOne({_id: device.userID}, {firstName: 1, lastName: 1, sites: 1})
                    .then((user) => {
                        const userInfo = {};
                        userInfo.userName = `${user.firstName} ${user.lastName}`;
                        user.sites.map((site) => {
                            if (site.id === device.siteId) {
                                userInfo.siteName = site.name;
                                site.gadgets.map((gadget) => {
                                    if (gadget.deviceId === deviceId) {
                                        userInfo.gadgetId = gadget.id;
                                        userInfo.gadgetName = gadget.name;
                                    }
                                })
                            }
                        })

                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {
                                deviceInfo: device,
                                userInfo
                            }
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}

const getSensorsReadings = async (req, res) => {
    try {
        const {gadgetId, cursor, user: {id: userID, role}} = await req.body;

        if (gadgetId === undefined) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        // The cursor is what the previous call returned as "nextCursor": "<updatedAt in milliseconds>_<record id>".
        // It is absent on the first call, which returns the newest readings.
        let cursorTime, cursorId;
        if (cursor !== undefined && cursor !== null && cursor !== "") {
            if (!/^\d+_[0-9a-f]{24}$/.test(cursor.toString())) {
                return res.status(400).json({
                    status: "failed",
                    error: req.i18n.t('iot.notCorrect'),
                    message: {}
                });
            }
            [cursorTime, cursorId] = cursor.toString().split('_');
        }

        await Users.findOne({'sites.gadgets.id': gadgetId}, {_id: 1, sites: 1})
            .then(async (user) => {
                if (!user) {
                    return res.status(400).json({
                        status: "failed",
                        error: req.i18n.t('iot.notCorrect'),
                        message: {}
                    });
                }

                if (role === 'USER' && user._id.toString() !== userID) {
                    return res.status(401).json({
                        status: "failed",
                        error: req.i18n.t('iot.notPermitted'),
                        message: {}
                    });
                }

                let deviceId;
                user.sites.map((site) => {
                    site.gadgets.map((gadget) => {
                        if (gadget.id === gadgetId) {
                            deviceId = gadget.deviceId;
                        }
                    });
                });

                const filter = {deviceId, variableName: {$in: VARIABLE_CATEGORIES.SENSORS}};
                if (cursorTime !== undefined) {
                    // Records older than the cursor; the record id breaks the tie between readings saved at the same moment
                    const updatedAt = new Date(Number(cursorTime));
                    filter.$or = [
                        {updatedAt: {$lt: updatedAt}},
                        {updatedAt: updatedAt, _id: {$lt: cursorId}}
                    ];
                }

                // One more record than the page size, only to know whether there is another page
                await DataLoggers.find(filter, {variableName: 1, value: 1, updatedAt: 1})
                    .sort({updatedAt: -1, _id: -1})
                    .limit(SENSORS_READINGS_PAGE_SIZE + 1)
                    .lean()
                    .then((records) => {
                        const hasMore = records.length > SENSORS_READINGS_PAGE_SIZE;
                        const page = records.slice(0, SENSORS_READINGS_PAGE_SIZE);
                        const last = page[page.length - 1];

                        res.status(200).json({
                            status: "success",
                            error: "",
                            message: {
                                readings: page.map((record) => ({
                                    variableName: record.variableName,
                                    value: record.value,
                                    updatedAt: record.updatedAt
                                })),
                                nextCursor: hasMore ? `${last.updatedAt.getTime()}_${last._id}` : null
                            }
                        });
                    })
                    .catch((err) => {
                        res.status(500).json({
                            status: "failed",
                            error: req.i18n.t('general.internalError'),
                            message: {
                                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                            }
                        });
                    });
            })
            .catch((err) => {
                res.status(500).json({
                    status: "failed",
                    error: req.i18n.t('general.internalError'),
                    message: {
                        info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
                    }
                });
            });
    }
    catch (err) {
        res.status(500).json({
            status: "failed",
            error: req.i18n.t('general.internalError'),
            message: {
                info: (process.env.ERROR_SHOW_DETAILS) === 'true' ? err.toString() : undefined
            }
        });
    }
}


const createScheduleMask = (repeatEvery, intervalValue = 1, selectedDays = null, dayOfMonth = null, month = null) => {
    let scheduleUnit = 0;
    let scheduleType = 0;
    let repetition = 0;
    let weekMask = 0;
    let dayMask = 0;
    let monthMask = 0;
    let mask = 0;

    switch (repeatEvery) {
        case "does not repeat":
            scheduleType = 0; // OneShot
            break;
        case "hour":
            scheduleType = 1; // FixedDelta
            scheduleUnit = 2; // Hours
            repetition = 1;
            break;

        case "day":
            scheduleType = 1; // FixedDelta
            scheduleUnit = 3; // Days
            repetition = 1;
            break;

        case "week":
            scheduleType = 2; // Weekly
            if (selectedDays && Array.isArray(selectedDays)) {
                for (let i = 0; i < selectedDays.length; i++) {
                    switch (selectedDays[i].toString().toLowerCase()) {
                        case "sun": weekMask |= (1 << 0); break;
                        case "mon": weekMask |= (1 << 1); break;
                        case "tue": weekMask |= (1 << 2); break;
                        case "wed": weekMask |= (1 << 3); break;
                        case "thu": weekMask |= (1 << 4); break;
                        case "fri": weekMask |= (1 << 5); break;
                        case "sat": weekMask |= (1 << 6); break;
                        default: return -1;
                    }
                }
            }
            else return -1;
            break;

        case "month":
            if (dayOfMonth > 31 || dayOfMonth < 1) return -1;
            scheduleType = 3; // Monthly
            dayMask = dayOfMonth || 1;
            break;

        case "year":
            if (dayOfMonth > 31 || dayOfMonth < 1) return -1;
            scheduleType = 4; // Yearly
            dayMask = dayOfMonth || 1;
            if (month) {
                const monthIndex = [
                    "jan", "feb", "mar", "apr", "may", "jun",
                    "jul", "aug", "sep", "oct", "nov", "dec"
                ].indexOf(month.toString().toLowerCase());
                if (monthIndex !== -1) {
                    monthMask = monthIndex;
                }
                else return -1;
            }
            break;
        default:
            console.error("Unknown repeatEvery value:", repeatEvery);
            return -1;
    }

    mask = (scheduleUnit << 30) >>> 0;
    mask |= (scheduleType << 26) >>> 0;

    switch (scheduleType) {
        case 1: // FixedDelta
            mask |= (repetition & 0x03FFFFFF);
            break;
        case 2: // Weekly
            mask |= (weekMask & 0x000000FF) >>> 0;
            break;
        case 3: // Monthly
            mask |= (dayMask & 0x000000FF) >>> 0;
            break;
        case 4: // Yearly
            mask |= ((monthMask << 8) & 0x0000FF00) >>> 0;
            mask |= (dayMask & 0x000000FF) >>> 0;
            break;
    }

    return mask >>> 0;
}

module.exports = {
    activateDevice,
    activateSite,
    addDevice,
    addGadget,
    addSite,
    addVariable,
    configureControlUnit,
    connectClient,
    createScheduleMask,
    deactivateDevice,
    deactivateSite,
    deleteSite,
    getDeviceInfo,
    getGadgetInfo,
    getSensorsReadings,
    getSiteInfo,
    getUserSites,
    preConfigureControlUnit,
    registerControlUnit,
    renameGadget,
    terminateDevice,
    renameSite,
    terminateSite,
    updateGadgetGPS,
    updateVariable,
    updateGadgetCrop,
    updateGadgetIrrigation,
    VARIABLE_CATEGORIES,
};