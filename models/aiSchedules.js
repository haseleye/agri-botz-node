const mongoose = require('mongoose');
const {Schema, model} = mongoose;

const aiScheduleSchema = new Schema({
    scheduleType: {
        type: String,
        enum: {
            values: ['SENSOR', 'IRRIGATION']
        }
    },
    values: [
        {
            frm: Number,
            len: Number,
            msk: Number,
            to: Number
        }
    ],
    inputs: {
        gps: {
            lat: Number,
            long: Number,
        },
        crop: {
            name: String,
            growthStage: Number
        },
        sensorsReadings: {
            soilN: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilP: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilK: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilPh: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilEc: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilTemp: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            soilMoisture: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            airTemp: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
            airHumidity: [
                {
                    value: Number,
                    capturedAt: Date
                }
            ],
        }
    },
    createdAt: Date,
    expiryAt: Date,
})

const aiScheduleModel = model('ai_schedule', aiScheduleSchema);

module.exports = aiScheduleModel;

