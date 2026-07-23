(function attachAnalysisWorkspace(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.AnalysisWorkspace = api;
})(typeof globalThis === "object" ? globalThis : this, function createApi() {
  "use strict";

  const SIZES = new Set(["small", "medium", "wide"]);

  function normalizeArea(item, createId) {
    if (!item || typeof item.profileId !== "string") return null;
    return {
      id:
        typeof item.id === "string" && item.id
          ? item.id
          : createId("analysis-area"),
      profileId: item.profileId,
      size: SIZES.has(item.size) ? item.size : "medium",
      autoAnalyze: item.autoAnalyze !== false,
    };
  }

  function reconcileAreas(candidate, profiles, createId) {
    const profileIds = new Set(profiles.map((profile) => profile.id));
    const seenProfiles = new Set();
    const seenAreas = new Set();
    const source = Array.isArray(candidate?.areas)
      ? candidate.areas
      : Array.isArray(candidate)
        ? candidate
        : [];
    const areas = [];

    for (const raw of source) {
      const area = normalizeArea(raw, createId);
      if (
        !area ||
        !profileIds.has(area.profileId) ||
        seenProfiles.has(area.profileId) ||
        seenAreas.has(area.id)
      ) {
        continue;
      }
      seenProfiles.add(area.profileId);
      seenAreas.add(area.id);
      areas.push(area);
    }

    if (!areas.length) {
      return profiles.map((profile) => ({
        id: createId("analysis-area"),
        profileId: profile.id,
        size: "medium",
        autoAnalyze: true,
      }));
    }
    return areas;
  }

  function serializeWorkspace(areas) {
    return {
      version: 2,
      areas: areas.map(({ id, profileId, size, autoAnalyze }) => ({
        id,
        profileId,
        size: SIZES.has(size) ? size : "medium",
        autoAnalyze: autoAnalyze !== false,
      })),
    };
  }

  function moveArea(areas, areaId, direction) {
    const index = areas.findIndex((area) => area.id === areaId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= areas.length) return false;
    const [area] = areas.splice(index, 1);
    areas.splice(target, 0, area);
    return true;
  }

  return {
    moveArea,
    reconcileAreas,
    serializeWorkspace,
  };
});
