(function () {
  const q = new URLSearchParams(location.search).get("hf");
  const root = q ? (q.endsWith("/") ? q : q + "/") : "https://huggingface.co/buckets/nanohit1/branchstate/resolve/";
  window.playConfig = {
    version: "stp-sota-r3-hf",
    sceneGroups: null,
    hfBase: new URL("slaytheprincess/", root).href,
    mediaBase: new URL("asset/", location.href).href,
    log: null,
  };
})();
