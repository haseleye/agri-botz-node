const mongoose = require('mongoose');
const {Schema, model} = mongoose;

const dataLoggerSchema = new Schema({
    variableId: String,
    variableName: String,
    deviceId: String,
    eventId: String,
    value: Object,
    updatedAt: Date,
});

dataLoggerSchema.index({variableId: 1, eventId: 1}, {unique: true});
// The AI jobs read the last 7 days of readings of a variable: without this index every query would scan the whole collection
dataLoggerSchema.index({variableId: 1, updatedAt: -1});
// getSensorsReadings pages through the readings of one device, newest first
dataLoggerSchema.index({deviceId: 1, updatedAt: -1, _id: -1});
const dataLoggerModel = model('data_logger', dataLoggerSchema);

module.exports = dataLoggerModel;
