(function () {
  const framework = globalThis.__nitroUIFramework
  if (framework?.id !== "a4313076d3d7d731caccd8b6ad86a9dfd36efe14290386acee91ccc2fffeed2a") throw new Error('Rebuild the app and its bytecode with the same native framework.')
  framework.start({"./app.js": function(require, module, exports) {
const require_rolldown_runtime = require("./rolldown-runtime-VM1MRLs8.js");
const require_framework = require("./framework-0ba_utZZ.js");
// node_modules/nitro-ui-glass/nitrogen/generated/shared/javascript/NativeLiquidGlassView.cjs
var require_NativeLiquidGlassView = /* @__PURE__ */ require_rolldown_runtime.__commonJSMin(((exports, module) => {
	const { NitroModules } = require_framework.require_commonjs();
	let hybridClass;
	module.exports = { get NativeLiquidGlassView() {
		if (hybridClass === void 0) hybridClass = NitroModules.getHybridClass("glass.NativeLiquidGlassView");
		return hybridClass;
	} };
}));
// node_modules/nitro-ui-glass/src/specs/NativeLiquidGlassView.nitro.ts
var import_NativeLiquidGlassView;
function init_NativeLiquidGlassView_nitro() {
	return (init_NativeLiquidGlassView_nitro = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_module();
		import_NativeLiquidGlassView = require_NativeLiquidGlassView();
	}))();
}
// node_modules/nitro-ui-glass/src/LiquidGlassView.ts
var LiquidGlassView;
function init_LiquidGlassView() {
	return (init_LiquidGlassView = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_src$1();
		init_NativeLiquidGlassView_nitro();
		LiquidGlassView = require_framework.registerView("LiquidGlassView", () => new import_NativeLiquidGlassView.NativeLiquidGlassView(), {
			...require_framework.viewPropsSetters,
			interactive: (view, interactive) => {
				view.interactive = interactive ?? false;
			},
			effect: (view, effect) => {
				view.effect = effect ?? "regular";
			},
			animated: (view, animated) => {
				view.animated = animated ?? true;
			},
			animationDuration: (view, duration) => {
				view.animationDuration = duration === void 0 ? void 0 : duration / 1e3;
			},
			tintColor: (view, tintColor) => {
				view.tintColor = tintColor === void 0 ? void 0 : require_framework.processColor(tintColor);
			},
			colorScheme: (view, colorScheme) => {
				view.colorScheme = colorScheme ?? "system";
			}
		});
	}))();
}
// node_modules/nitro-ui-glass/nitrogen/generated/shared/javascript/NativeLiquidGlassContainerView.cjs
var require_NativeLiquidGlassContainerView = /* @__PURE__ */ require_rolldown_runtime.__commonJSMin(((exports, module) => {
	const { NitroModules } = require_framework.require_commonjs();
	let hybridClass;
	module.exports = { get NativeLiquidGlassContainerView() {
		if (hybridClass === void 0) hybridClass = NitroModules.getHybridClass("glass.NativeLiquidGlassContainerView");
		return hybridClass;
	} };
}));
// node_modules/nitro-ui-glass/src/specs/NativeLiquidGlassContainerView.nitro.ts
var import_NativeLiquidGlassContainerView;
function init_NativeLiquidGlassContainerView_nitro() {
	return (init_NativeLiquidGlassContainerView_nitro = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_module();
		import_NativeLiquidGlassContainerView = require_NativeLiquidGlassContainerView();
	}))();
}
function init_LiquidGlassContainerView() {
	return (init_LiquidGlassContainerView = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_src$1();
		init_NativeLiquidGlassContainerView_nitro();
		require_framework.registerView("LiquidGlassContainerView", () => new import_NativeLiquidGlassContainerView.NativeLiquidGlassContainerView(), {
			...require_framework.viewPropsSetters,
			spacing: (view, spacing) => {
				view.spacing = spacing ?? 0;
			}
		});
	}))();
}
// node_modules/nitro-ui-glass/nitrogen/generated/shared/javascript/LiquidGlass.cjs
var require_LiquidGlass = /* @__PURE__ */ require_rolldown_runtime.__commonJSMin(((exports, module) => {
	const { NitroModules } = require_framework.require_commonjs();
	let hybridClass;
	module.exports = { get LiquidGlass() {
		if (hybridClass === void 0) hybridClass = NitroModules.getHybridClass("glass.LiquidGlass");
		return hybridClass;
	} };
}));
// node_modules/nitro-ui-glass/src/specs/LiquidGlass.nitro.ts
var import_LiquidGlass;
function init_LiquidGlass_nitro() {
	return (init_LiquidGlass_nitro = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_module();
		import_LiquidGlass = require_LiquidGlass();
	}))();
}
// node_modules/nitro-ui-glass/src/isLiquidGlassSupported.ts
var isLiquidGlassSupported;
function init_isLiquidGlassSupported() {
	return (init_isLiquidGlassSupported = require_rolldown_runtime.__esmMin(() => {
		init_LiquidGlass_nitro();
		isLiquidGlassSupported = import_LiquidGlass.LiquidGlass.isSupported;
	}))();
}
// node_modules/nitro-ui-glass/src/index.ts
function init_src() {
	return (init_src = require_rolldown_runtime.__esmMin(() => {
		init_LiquidGlassView();
		init_LiquidGlassContainerView();
		init_isLiquidGlassSupported();
	}))();
}
// \0nitro-image-name:nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab
var _nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab_default;
function init__nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab() {
	return (init__nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab = require_rolldown_runtime.__esmMin(() => {
		_nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab_default = "nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab";
	}))();
}
// \0nitro-asset:nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab
var load$2, image$2;
function init__nitro_asset_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab() {
	return (init__nitro_asset_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_hybrids();
		init__nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab();
		load$2 = async () => ({ resourceName: _nitro_image_name_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab_default });
		image$2 = new require_framework.import_ImageLoader.ImageLoader(load$2);
	}))();
}
// \0nitro-image-name:nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f
var _nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f_default;
function init__nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f() {
	return (init__nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f = require_rolldown_runtime.__esmMin(() => {
		_nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f_default = "nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f";
	}))();
}
// \0nitro-asset:nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f
var load$1, image$1;
function init__nitro_asset_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f() {
	return (init__nitro_asset_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_hybrids();
		init__nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f();
		load$1 = async () => ({ resourceName: _nitro_image_name_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f_default });
		image$1 = new require_framework.import_ImageLoader.ImageLoader(load$1);
	}))();
}
// \0nitro-image-name:nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6
var _nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6_default;
function init__nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6() {
	return (init__nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6 = require_rolldown_runtime.__esmMin(() => {
		_nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6_default = "nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6";
	}))();
}
// \0nitro-asset:nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6
var load, image;
function init__nitro_asset_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6() {
	return (init__nitro_asset_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6 = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_hybrids();
		init__nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6();
		load = async () => ({ resourceName: _nitro_image_name_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6_default });
		image = new require_framework.import_ImageLoader.ImageLoader(load);
	}))();
}
// src/App.tsx
function HomeScreen() {
	const $ = (0, import_compiler_runtime.c)(7);
	const colorScheme = require_framework.useColorScheme();
	let t0;
	if ($[0] === Symbol.for("react.memo_cache_sentinel")) {
		t0 = {
			flex: 1,
			justifyContent: "center",
			alignItems: "center"
		};
		$[0] = t0;
	} else t0 = $[0];
	let t1;
	if ($[1] === Symbol.for("react.memo_cache_sentinel")) {
		t1 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.Image, {
			image,
			layout: {
				width: 176,
				height: 80,
				marginBottom: 16
			}
		});
		$[1] = t1;
	} else t1 = $[1];
	const t2 = colorScheme === "dark" ? "white" : "black";
	let t3;
	if ($[2] !== t2) {
		t3 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.Text, {
			fontSize: 28,
			color: t2,
			children: "NitroUI"
		});
		$[2] = t2;
		$[3] = t3;
	} else t3 = $[3];
	let t4;
	if ($[4] === Symbol.for("react.memo_cache_sentinel")) {
		t4 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.Text, {
			color: 0x666666ff,
			layout: { marginTop: 8 },
			children: "Edit src/App.tsx to get started."
		});
		$[4] = t4;
	} else t4 = $[4];
	let t5;
	if ($[5] !== t3) {
		t5 = /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(require_framework.View, {
			layout: t0,
			children: [
				t1,
				t3,
				t4
			]
		});
		$[5] = t3;
		$[6] = t5;
	} else t5 = $[6];
	return t5;
}
function ExploreScreen() {
	const $ = (0, import_compiler_runtime.c)(7);
	const colorScheme = require_framework.useColorScheme();
	let t0;
	if ($[0] === Symbol.for("react.memo_cache_sentinel")) {
		const gesture = new require_framework.import_TapGestureRecognizer.TapGestureRecognizer();
		gesture.onTap = _temp;
		t0 = [gesture];
		$[0] = t0;
	} else t0 = $[0];
	const openDocs = t0;
	let t1;
	let t2;
	if ($[1] === Symbol.for("react.memo_cache_sentinel")) {
		t1 = {
			flex: 1,
			justifyContent: "center",
			alignItems: "center"
		};
		t2 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.Text, {
			color: 0x666666ff,
			children: "Add screens in src/App.tsx."
		});
		$[1] = t1;
		$[2] = t2;
	} else {
		t1 = $[1];
		t2 = $[2];
	}
	let t3;
	let t4;
	if ($[3] === Symbol.for("react.memo_cache_sentinel")) {
		t3 = {
			cornerRadius: 22,
			background: buttonBackground
		};
		t4 = {
			marginTop: 16,
			paddingVertical: 12,
			paddingHorizontal: 20
		};
		$[3] = t3;
		$[4] = t4;
	} else {
		t3 = $[3];
		t4 = $[4];
	}
	const t5 = colorScheme === "dark" ? "white" : "black";
	let t6;
	if ($[5] !== t5) {
		t6 = /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(require_framework.View, {
			layout: t1,
			children: [t2, /* @__PURE__ */ (0, import_jsx_runtime.jsx)(LiquidGlassView, {
				interactive: true,
				style: t3,
				layout: t4,
				gestureRecognizers: openDocs,
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.Text, {
					color: t5,
					children: "Read the docs"
				})
			})]
		});
		$[5] = t5;
		$[6] = t6;
	} else t6 = $[6];
	return t6;
}
function _temp() {
	require_framework.import_Linking.Linking.openURL("https://nitro-ui.com").catch(console.error);
}
function App() {
	const $ = (0, import_compiler_runtime.c)(2);
	let t0;
	if ($[0] === Symbol.for("react.memo_cache_sentinel")) {
		t0 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Tab.Screen, {
			name: "Home",
			component: HomeScreen,
			options: { tabBarIcon: image$1 }
		});
		$[0] = t0;
	} else t0 = $[0];
	let t1;
	if ($[1] === Symbol.for("react.memo_cache_sentinel")) {
		t1 = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(require_framework.BaseNavigationContainer, { children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(Tab.Navigator, { children: [t0, /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Tab.Screen, {
			name: "Explore",
			component: ExploreScreen,
			options: { tabBarIcon: image$2 }
		})] }) });
		$[1] = t1;
	} else t1 = $[1];
	return t1;
}
var import_compiler_runtime, import_jsx_runtime, Tab, buttonBackground;
function init_App() {
	return (init_App = require_rolldown_runtime.__esmMin(() => {
		import_compiler_runtime = require_framework.require_compiler_runtime();
		require_framework.init_src$2();
		init_src();
		require_framework.init_src();
		require_framework.init_src$1();
		init__nitro_asset_nitro_image_f7fd7d97898089d04adf475bd559d058feb70e57358a431c849efc332bf8e1ab();
		init__nitro_asset_nitro_image_52a85fffb98f6fc597497eca5f436fcf7af813a30a927ea47143c546104e203f();
		init__nitro_asset_nitro_image_5c7c84787d5099228d85f31c46ea37dce48c8a4748b50b4061d3cfb8258201b6();
		import_jsx_runtime = require_framework.require_jsx_runtime();
		Tab = require_framework.createBottomTabNavigator();
		buttonBackground = isLiquidGlassSupported ? void 0 : "rgba(120, 120, 128, 0.16)";
	}))();
}
// src/cart.ts
/** Adds up a cart. An empty cart is a bug in the caller. */
function subtotal(items) {
	if (items.length === 0) throw new Error("empty cart");
	return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}
function checkout(items) {
	return `total ${subtotal(items)}`;
}
// src/index.tsx
function init_src$1() {
	return (init_src$1 = require_rolldown_runtime.__esmMin(() => {
		require_framework.init_src$1();
		init_App();
		if (globalThis.__spikeCrash) checkout([]);
		require_framework.registerApp(App);
	}))();
}
init_src$1();

}}, "./app.js")
})()
