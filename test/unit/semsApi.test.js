"use strict";

const crypto = require("node:crypto");
const { expect } = require("chai");
const sinon = require("sinon");
const { SemsApi } = require("../../lib/semsApi");
const { SemsAuthError, SemsRateLimitError, SemsNetworkError, SemsProtocolError } = require("../../lib/errors");

function jsonResponse(status, body) {
    return {
        status,
        text: async () => JSON.stringify(body),
    };
}

describe("lib/semsApi SemsApi", () => {
    let fetchStub;
    let noopLog;

    beforeEach(() => {
        fetchStub = sinon.stub(global, "fetch");
        noopLog = sinon.spy();
    });

    afterEach(() => {
        fetchStub.restore();
    });

    function newApi() {
        return new SemsApi({ account: "test@example.com", password: "s3cret", requestTimeoutMs: 1000, log: noopLog });
    }

    it("throws SemsAuthError immediately if credentials are missing", () => {
        expect(() => new SemsApi({ account: "", password: "", log: noopLog })).to.throw(SemsAuthError);
    });

    it("logs in via the new SEMS+ endpoint (EU-regional host, not the global one) when it succeeds", async () => {
        fetchStub.resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t1", timestamp: 123 },
            }),
        );

        const api = newApi();
        const session = await api.login();

        expect(session.token).to.equal("t1");
        expect(fetchStub.calledOnce).to.equal(true);
        // Must be the EU-regional host - the global "semsplus.goodwe.com" host
        // (without the "eu-" prefix) has been confirmed to reject valid
        // credentials for real accounts (see comment above NEW_LOGIN_URL).
        expect(fetchStub.firstCall.args[0]).to.equal(
            "https://eu-semsplus.goodwe.com/web/sems/sems-user/api/v1/auth/cross-login",
        );
        // Must identify as the real semsPlusWeb browser client (not the
        // iOS-app identity used for the classic/legacy endpoints) and carry
        // an x-signature header, matching real browser traffic exactly -
        // sending the wrong client identity to this web-only endpoint is a
        // plausible cause of real "C0602 account_login_abnormal" rejections.
        const headers = fetchStub.firstCall.args[1].headers;
        expect(headers).to.have.property("x-signature");
        expect(headers["User-Agent"]).to.not.include("PVMaster");
        const tokenHeader = JSON.parse(headers.token);
        expect(tokenHeader.client).to.equal("semsPlusWeb");
    });

    it("falls back to the legacy CrossLogin endpoint if the new one fails", async () => {
        fetchStub.onCall(0).resolves(jsonResponse(200, { code: 100, msg: "unsupported client" }));
        fetchStub.onCall(1).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u2", token: "t2", timestamp: 456 },
            }),
        );

        const api = newApi();
        const session = await api.login();

        expect(session.token).to.equal("t2");
        expect(fetchStub.callCount).to.equal(2);
        expect(fetchStub.secondCall.args[0]).to.include("semsportal.com/api/v3/Common/CrossLogin");
    });

    it("throws SemsAuthError if both login variants are rejected", async () => {
        fetchStub.resolves(jsonResponse(200, { code: 999, msg: "invalid password" }));

        const api = newApi();
        await expect(api.login()).to.be.rejectedWith(SemsAuthError);
    });

    it("raises SemsRateLimitError with the documented retry-after on GY0429 (classic _authenticatedPost path, exercised via getOwnedPowerStations)", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub.onCall(1).resolves(jsonResponse(200, { code: "GY0429", msg: "too many requests" }));

        const api = newApi();
        await api.login();

        let caught;
        try {
            await api.getOwnedPowerStations();
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(SemsRateLimitError);
        expect(caught.retryAfterSeconds).to.equal(300);
    });

    it("transparently re-logs in once when the classic session looks expired, then retries the call (via getOwnedPowerStations)", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        // first data call: session expired
        fetchStub
            .onCall(1)
            .resolves(jsonResponse(200, { code: 100002, msg: "Authorization expired, please re-login" }));
        // re-login
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t-new", timestamp: 2 },
            }),
        );
        // retried data call succeeds
        fetchStub.onCall(3).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                data: [{ powerStationId: "id-1", stationName: "Anlage 1" }],
            }),
        );

        const api = newApi();
        await api.login();
        const stations = await api.getOwnedPowerStations();

        expect(stations).to.deep.equal([{ id: "id-1", name: "Anlage 1" }]);
        expect(fetchStub.callCount).to.equal(4);
    });

    it("wraps network failures (timeout/abort) as SemsNetworkError", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub.onCall(1).rejects(Object.assign(new Error("aborted"), { name: "AbortError" }));

        const api = newApi();
        await api.login();
        await expect(api.getMonitorDetail("station-1")).to.be.rejectedWith(SemsNetworkError);
    });

    it("wraps non-JSON responses as SemsProtocolError", async () => {
        fetchStub.resolves({ status: 200, text: async () => "<html>not json</html>" });
        const api = newApi();
        await expect(api.login()).to.be.rejectedWith(SemsProtocolError);
    });

    it("getOwnedPowerStations() normalises array responses", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu.semsportal.com/api",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub.onCall(1).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                data: [{ powerStationId: "id-1", stationName: "Anlage 1" }],
            }),
        );

        const api = newApi();
        await api.login();
        const stations = await api.getOwnedPowerStations();
        expect(stations).to.deep.equal([{ id: "id-1", name: "Anlage 1" }]);
    });

    it("getMonitorDetail() calls the SEMS+ gateway API directly (no classic PowerStation probing), using the real signature scheme", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u1", token: "t1", timestamp: 1784490221381 },
            }),
        );
        fetchStub.onCall(1).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: { name: "Test Station", pvCapacity: 12.18, googleAddress: "Somewhere 1", status: "0" },
            }),
        );
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: {
                    total: 1,
                    deviceDetailList: [
                        {
                            deviceType: "INVERTER",
                            statusDetailList: [
                                {
                                    detailMap: {
                                        SN123: { sn: "SN123", name: "Garage", deviceType: "INVERTER", status: 0 },
                                    },
                                },
                            ],
                        },
                    ],
                },
            }),
        );
        fetchStub.onCall(3).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "ac", factors: [{ code: "pAc", data: "2.5", unit: "kW" }] }],
            }),
        );
        fetchStub.onCall(4).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "telecounting_today", factors: [{ code: "proPvStatsToday", data: "12.3" }] }],
            }),
        );

        fetchStub.onCall(5).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "telecounting_lifetime", factors: [{ code: "proPvStatsTotal", data: "456.7" }] }],
            }),
        );

        const api = newApi();
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        // Only 6 calls total: login + basic/info + device list + telemetry +
        // two telecounting requests - no classic /v3//v2//v1 PowerStation probing at all.
        expect(fetchStub.callCount).to.equal(6);
        expect(fetchStub.getCall(1).args[0]).to.include("/sems-plant/api/portal/stations/basic/info");

        expect(detail.info.stationname).to.equal("Test Station");
        expect(detail.info.capacity).to.equal(12.18);
        expect(detail.kpi.pac).to.equal(2500);
        expect(detail.kpi.power).to.equal(12.3);
        expect(detail.kpi.total_power).to.equal(456.7);
        expect(detail.inverter).to.have.lengthOf(1);
        expect(detail.inverter[0].sn).to.equal("SN123");
        expect(detail.inverter[0].pac).to.equal(2500);

        // Verify the x-signature header on the gateway calls matches the
        // real, empirically reverse-engineered formula (see GATEWAY_CLIENT
        // comment in lib/semsApi.js): base64(sha256(`${ts}@${uid}@${token}`) + "@" + ts).
        const basicInfoCall = fetchStub.getCall(1);
        const headers = basicInfoCall.args[1].headers;
        expect(headers).to.have.property("x-signature");
        const decoded = Buffer.from(headers["x-signature"], "base64").toString("utf8");
        const [hash, ts] = decoded.split("@");
        const expectedHash = crypto.createHash("sha256").update(`${ts}@u1@t1`).digest("hex");
        expect(hash).to.equal(expectedHash);
        const tokenHeader = JSON.parse(headers.token);
        expect(tokenHeader).to.include({ uid: "u1", token: "t1", client: "semsPlusWeb" });
    });

    it("getMonitorDetail() re-logins once and retries on a stale gateway session, then succeeds", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        // First basic/info call: stale session, rejected.
        fetchStub.onCall(1).resolves(
            jsonResponse(200, {
                code: "C0602",
                description: "账号登录异常",
                translationCode: "account_login_abnormal",
            }),
        );
        // Automatic re-login...
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u2", token: "t2", timestamp: 2 },
            }),
        );
        // ...then the SAME basic/info call retried with the fresh session succeeds.
        fetchStub
            .onCall(3)
            .resolves(jsonResponse(200, { code: "00000", description: "成功", data: { name: "Recovered Station" } }));
        // Device list: empty, so no further per-device calls are made.
        fetchStub.onCall(4).resolves(jsonResponse(200, { code: "00000", description: "成功", data: { total: 0 } }));

        const api = newApi();
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        expect(detail.info.stationname).to.equal("Recovered Station");
        expect(fetchStub.callCount).to.equal(5);
        // The retried basic/info call must use the NEW session's credentials.
        const retriedTokenHeader = JSON.parse(fetchStub.getCall(3).args[1].headers.token);
        expect(retriedTokenHeader).to.include({ uid: "u2", token: "t2" });
    });

    it("getMonitorDetail() throws if the gateway fails again even after the one automatic re-login retry", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub.onCall(1).resolves(jsonResponse(200, { code: "C0602", description: "账号登录异常" }));
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u2", token: "t2", timestamp: 2 },
            }),
        );
        // Retry fails too - must give up after exactly one retry, not loop forever.
        fetchStub.onCall(3).resolves(jsonResponse(200, { code: "C0602", description: "账号登录异常" }));

        const api = newApi();
        await api.login();

        let caught;
        try {
            await api.getMonitorDetail("station-1");
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(SemsProtocolError);
        expect(caught.message).to.include("账号登录异常");
        expect(fetchStub.callCount).to.equal(4);
    });

    it("getMonitorDetail() fetches per-inverter battery telemetry when enableBattery is on", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub.onCall(1).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: { name: "Test Station", pvCapacity: 8.74, status: "1" },
            }),
        );
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: {
                    total: 1,
                    deviceDetailList: [
                        {
                            deviceType: "INVERTER",
                            statusDetailList: [
                                {
                                    detailMap: {
                                        SN123: { sn: "SN123", name: "GW8K-ET", deviceType: "INVERTER", status: 5 },
                                    },
                                },
                            ],
                        },
                    ],
                },
            }),
        );
        fetchStub.onCall(3).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "ac", factors: [{ code: "pAc", data: "0.481" }] }],
            }),
        );
        fetchStub.onCall(4).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "telecounting_today", factors: [{ code: "proPvStatsToday", data: "34.9" }] }],
            }),
        );
        fetchStub.onCall(5).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ code: "telecounting_lifetime", factors: [{ code: "proPvStatsTotal", data: "456.7" }] }],
            }),
        );
        // relatedDevices() - one attached BAT_SYS device, matching real captured traffic exactly.
        fetchStub.onCall(6).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [{ sn: "VD200100198000ETU229W3397", name: "BAT1", type: "BAT_SYS", status: 7, soc: 90.0 }],
            }),
        );
        // BAT_SYS telemetry() - real field names/units confirmed from captured browser traffic.
        fetchStub.onCall(7).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: [
                    {
                        code: "runtime",
                        factors: [
                            { code: "soc", data: "90" },
                            { code: "pBat", data: "0.66927" },
                            { code: "voltage", data: "318.7" },
                            { code: "a", data: "2.1" },
                            { code: "batSysTemp", data: "25.5" },
                            { code: "aMaxChar", data: "10" },
                            { code: "aMaxDischar", data: "25" },
                        ],
                    },
                ],
            }),
        );

        const api = new SemsApi({
            account: "test@example.com",
            password: "s3cret",
            requestTimeoutMs: 1000,
            log: noopLog,
            enableBattery: true,
        });
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        expect(fetchStub.callCount).to.equal(8);
        expect(fetchStub.getCall(6).args[0]).to.include("/relatedDevices");
        expect(fetchStub.getCall(7).args[0]).to.include("VD200100198000ETU229W3397");
        expect(fetchStub.getCall(7).args[0]).to.include("/telemetry");

        expect(detail.inverter[0].battery).to.deep.equal({
            soc: 90,
            power: 0.66927,
            voltage: 318.7,
            current: 2.1,
            temperature: 25.5,
            maxChargeCurrent: 10,
            maxDischargeCurrent: 25,
        });
    });

    it("getMonitorDetail() never calls relatedDevices/battery telemetry when enableBattery is off (default)", async () => {
        fetchStub.onCall(0).resolves(
            jsonResponse(200, {
                code: 0,
                msg: "success",
                api: "https://eu-gateway.semsportal.com/sems",
                data: { uid: "u1", token: "t1", timestamp: 1 },
            }),
        );
        fetchStub
            .onCall(1)
            .resolves(
                jsonResponse(200, { code: "00000", description: "成功", data: { name: "Test Station", status: "1" } }),
            );
        fetchStub.onCall(2).resolves(
            jsonResponse(200, {
                code: "00000",
                description: "成功",
                data: {
                    total: 1,
                    deviceDetailList: [
                        {
                            deviceType: "INVERTER",
                            statusDetailList: [
                                {
                                    detailMap: {
                                        SN123: { sn: "SN123", name: "GW8K-ET", deviceType: "INVERTER", status: 5 },
                                    },
                                },
                            ],
                        },
                    ],
                },
            }),
        );
        fetchStub.onCall(3).resolves(jsonResponse(200, { code: "00000", description: "成功", data: [] }));
        fetchStub.onCall(4).resolves(jsonResponse(200, { code: "00000", description: "成功", data: [] }));

        fetchStub.onCall(5).resolves(jsonResponse(200, { code: "00000", description: "成功", data: [] }));

        const api = newApi(); // enableBattery not set -> defaults to false
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        // Exactly 6 calls (login + basic/info + device list + telemetry + 2x telecounting) - no
        // relatedDevices/battery-telemetry calls at all when the feature is off.
        expect(fetchStub.callCount).to.equal(6);
        expect(detail.inverter[0].battery).to.equal(undefined);
    });
});

describe("SemsApi gateway counters", () => {
    let fetchStub;
    let logs;

    const ok = data => jsonResponse(200, { code: "00000", description: "ok", data });
    const rejected = code => jsonResponse(200, { code, description: "rejected" });
    const login = () =>
        jsonResponse(200, {
            code: 0,
            msg: "success",
            api: "https://eu-gateway.semsportal.com/sems",
            data: { uid: "u", token: "t", timestamp: 1 },
        });
    const devices = (...serials) =>
        ok({
            deviceDetailList: [
                {
                    deviceType: "INVERTER",
                    statusDetailList: [
                        { detailMap: Object.fromEntries(serials.map(sn => [sn, { sn, name: sn, status: 5 }])) },
                    ],
                },
            ],
        });
    // the gateway answers one group per request
    const counters = (group, today, total) => {
        const value = group === "telecounting_today" ? today : total;
        const code = group === "telecounting_today" ? "proPvStatsToday" : "proPvStatsTotal";
        return ok([{ code: group, factors: value === undefined ? [] : [{ code, data: value }] }]);
    };

    // answers by URL, so the tests do not depend on the order of the calls
    function server(answers) {
        const calls = [];
        fetchStub.callsFake(async url => {
            calls.push(String(url));
            if (/cross-login|CrossLogin/i.test(url)) {
                return login();
            }
            if (url.includes("basic/info")) {
                return ok({ name: "Station" });
            }
            if (url.includes("all-status")) {
                return answers.devices;
            }
            const match = /equipments\/(\w+)\/(telemetry|telecounting)/.exec(url);
            return answers[match[2]](match[1], new URL(url).searchParams.get("groups"));
        });
        return calls;
    }

    const logins = calls => calls.filter(url => /cross-login|CrossLogin/i.test(url)).length;

    function create() {
        logs = [];
        return new SemsApi({
            account: "a@example.com",
            password: "secret",
            log: (level, message) => logs.push({ level, message }),
        });
    }

    beforeEach(() => {
        fetchStub = sinon.stub(global, "fetch");
    });
    afterEach(() => sinon.restore());

    it("asks for every counter group on its own and delivers today and total", async () => {
        const calls = server({
            devices: devices("SN1", "SN2"),
            telemetry: () => ok([{ code: "ac", factors: [{ code: "pAc", data: "1.5" }] }]),
            telecounting: (sn, group) =>
                sn === "SN1" ? counters(group, "19.6", "366.3") : counters(group, "8.2", "5992.2"),
        });
        const api = create();
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        const urls = calls.filter(call => call.includes("SN1/telecounting")).map(call => new URL(call));
        expect(urls.map(url => url.searchParams.getAll("groups"))).to.deep.equal([
            ["telecounting_today"],
            ["telecounting_lifetime"],
        ]);
        expect(urls[0].searchParams.get("pwId")).to.equal("station-1");
        expect(detail.kpi.power).to.equal(27.8);
        expect(detail.kpi.total_power).to.equal(6358.5);
        expect(detail.inverter[1].eday).to.equal(8.2);
        expect(detail.warnings).to.deep.equal([]);
    });

    it("reports no total instead of 0 or a partial sum", async () => {
        server({
            devices: devices("SN1", "SN2"),
            telemetry: () => ok([]),
            telecounting: (sn, group) =>
                sn === "SN1" ? counters(group, "19.6", "366.3") : counters(group, undefined, "5992.2"),
        });
        const api = create();
        await api.login();
        const detail = await api.getMonitorDetail("station-1");

        expect(detail.kpi.power).to.equal(undefined);
        expect(detail.kpi.total_power).to.equal(6358.5);
    });

    it("does not log in again for a rejected request and warns once", async () => {
        const calls = server({
            devices: devices("SN1"),
            telemetry: () => ok([]),
            telecounting: () => rejected("A0400"),
        });
        const api = create();
        await api.login();
        const first = await api.getMonitorDetail("station-1");
        await api.getMonitorDetail("station-1");

        expect(logins(calls)).to.equal(1);
        expect(calls.filter(call => call.includes("telecounting"))).to.have.lengthOf(4);
        expect(first.kpi.power).to.equal(undefined);
        expect(first.warnings[0]).to.include("A0400");
        expect(logs.filter(entry => entry.level === "warn")).to.have.lengthOf(2);
    });

    it("tries a new login only once for an unknown error that stays", async () => {
        const calls = server({
            devices: devices("SN1"),
            telemetry: () => ok([]),
            telecounting: () => rejected("C0602"),
        });
        const api = create();
        await api.login();
        for (let i = 0; i < 5; i++) {
            await api.getMonitorDetail("station-1");
        }
        // the first login and the single retry
        expect(logins(calls)).to.equal(2);
    });

    it("logs the recovery of a failing request", async () => {
        let broken = true;
        server({
            devices: devices("SN1"),
            telemetry: () => ok([]),
            telecounting: (sn, group) => (broken ? rejected("A0400") : counters(group, "1", "2")),
        });
        const api = create();
        await api.login();
        await api.getMonitorDetail("station-1");
        broken = false;
        const detail = await api.getMonitorDetail("station-1");

        expect(detail.warnings).to.deep.equal([]);
        expect(logs.some(entry => entry.level === "info" && entry.message.includes("works again"))).to.equal(true);
    });
});

describe("SemsApi robustness", () => {
    let fetchStub;

    const ok = data => jsonResponse(200, { code: "00000", description: "ok", data });
    const rejected = code => jsonResponse(200, { code, description: "rejected" });
    const loginOk = () =>
        jsonResponse(200, {
            code: 0,
            msg: "success",
            api: "https://eu-gateway.semsportal.com/sems",
            data: { uid: "u", token: "t", timestamp: 1 },
        });
    const twoInverters = () =>
        ok({
            deviceDetailList: [
                {
                    deviceType: "INVERTER",
                    statusDetailList: [{ detailMap: { SN1: { sn: "SN1" }, SN2: { sn: "SN2" } } }],
                },
            ],
        });

    // answers by URL; "logins" is called for every login request
    function server({ login = loginOk, basic, devices = twoInverters, equipment = () => ok([]) }) {
        const calls = [];
        fetchStub.callsFake(async url => {
            calls.push(String(url));
            if (/cross-login|CrossLogin/i.test(url)) {
                return login(calls.filter(call => /cross-login|CrossLogin/i.test(call)).length);
            }
            if (url.includes("basic/info")) {
                return basic ? basic() : ok({ name: "Station" });
            }
            if (url.includes("all-status")) {
                return devices();
            }
            return equipment(String(url));
        });
        return calls;
    }
    const logins = calls => calls.filter(url => /cross-login|CrossLogin/i.test(url)).length;

    async function poll() {
        const api = new SemsApi({ account: "a@example.com", password: "secret", log: () => {} });
        await api.login();
        return api.getMonitorDetail("station-1");
    }
    const failure = promise =>
        promise.then(
            () => null,
            error => error,
        );

    beforeEach(() => {
        fetchStub = sinon.stub(global, "fetch");
    });
    afterEach(() => sinon.restore());

    for (const code of ["GY0429", "A0501"]) {
        it(`backs off on rate-limit code ${code} without logging in again`, async () => {
            const calls = server({ basic: () => rejected(code) });
            expect(await failure(poll())).to.be.instanceOf(SemsRateLimitError);
            expect(logins(calls)).to.equal(1);
        });

        it(`aborts the poll if a device request is rate limited (${code})`, async () => {
            const calls = server({ equipment: () => rejected(code) });
            expect(await failure(poll())).to.be.instanceOf(SemsRateLimitError);
            expect(logins(calls)).to.equal(1);
            expect(calls.filter(url => url.includes("equipments"))).to.have.lengthOf(1);
        });
    }

    it("aborts the poll if the new login fails instead of repeating it for every device", async () => {
        const calls = server({
            login: n => (n === 1 ? loginOk() : rejected("C0602")),
            equipment: () => rejected("C0602"),
        });
        expect(await failure(poll())).to.be.instanceOf(SemsAuthError);
        // the first login, then one attempt with both login variants
        expect(logins(calls)).to.be.at.most(3);
        expect(calls.filter(url => url.includes("equipments"))).to.have.lengthOf(1);
    });

    it("logs in again at most once per poll", async () => {
        const calls = server({ equipment: () => rejected("C0001") });
        const detail = await poll();
        expect(logins(calls)).to.equal(2);
        expect(detail.warnings.length).to.be.greaterThan(0);
    });

    it("fails the poll if the device list is unavailable", async () => {
        server({ devices: () => rejected("A0400") });
        expect(await failure(poll())).to.be.instanceOf(SemsProtocolError);
    });

    it("does not report a partial station power", async () => {
        server({
            equipment: url =>
                url.includes("SN2/telemetry")
                    ? rejected("A0400")
                    : ok([{ code: "ac", factors: [{ code: "pAc", data: "3.2" }] }]),
        });
        const detail = await poll();
        expect(detail.kpi.pac).to.equal(undefined);
        expect(detail.inverter[0].pac).to.equal(3200);
        expect(detail.inverter[1].pac).to.equal(undefined);
    });

    it("counts an inverter that answers without power as 0", async () => {
        server({});
        const detail = await poll();
        expect(detail.inverter.map(inv => inv.pac)).to.deep.equal([0, 0]);
        expect(detail.kpi.pac).to.equal(0);
    });
});
