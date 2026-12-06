const {runForGadget} = require('../ai/triggers');

// Admin only: run the AI missions for one gadget now (testing and support), optionally as a dry run
const runAi = async (req, res) => {
    try {
        const {deviceId, mission, dryRun, force} = await req.body;

        if (typeof deviceId !== 'string' || deviceId === '' || (mission !== undefined && !['SENSOR', 'IRRIGATION', 'BOTH'].includes(mission))
            || (dryRun !== undefined && typeof dryRun !== 'boolean') || (force !== undefined && typeof force !== 'boolean')) {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notComplete'),
                message: {}
            });
        }

        const result = await runForGadget({deviceId, mission, dryRun, force});
        if (result.error === 'GADGET_NOT_FOUND') {
            return res.status(400).json({
                status: "failed",
                error: req.i18n.t('iot.notCorrect'),
                message: {}
            });
        }

        return res.status(200).json({
            status: "success",
            error: "",
            message: result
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

module.exports = {runAi};
