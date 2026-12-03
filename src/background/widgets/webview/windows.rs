use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};

use seelen_core::{
    Rect,
    system_state::{AppBarEdge, ZOrder},
};
use slu_utils::windows::AppBarData;
use tauri::Manager;
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        RDW_ALLCHILDREN, RDW_ERASE, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW, RedrawWindow,
    },
    UI::WindowsAndMessaging::{
        GW_HWNDNEXT, GetTopWindow, GetWindow, SWP_ASYNCWINDOWPOS, WINDOW_STYLE, WS_CAPTION,
        WS_POPUP, WS_THICKFRAME,
    },
};

use crate::{
    app::get_app_handle,
    error::{Result, ResultLogExt},
    platform::{
        hook::{HookManager, WindowEvent},
        window::{Window, WindowsWindowExt},
    },
    utils::lock_free::TracedMutex,
    windows_api::WindowsApi,
};

const WINUI_WINDOW_CLASS: &str = "WinUIDesktopWin32WindowClass";

/// Max snaps of the same window inside [`SNAP_RETRY_WINDOW`] before giving up on it.
const SNAP_MAX_RETRIES: usize = 3;
const SNAP_RETRY_WINDOW: Duration = Duration::from_secs(10);

/// Windows already registered as app bars (`ABM_NEW`), to avoid registering them twice.
static REGISTERED_BARS: LazyLock<TracedMutex<Vec<isize>>> =
    LazyLock::new(|| TracedMutex::new(Vec::new()));

/// Recent snaps of [`start_borderless_fullscreen_guard`] as (hwnd, when), to not fight forever
/// with apps that move themselves back.
static RECENT_SNAPS: LazyLock<TracedMutex<Vec<(isize, Instant)>>> =
    LazyLock::new(|| TracedMutex::new(Vec::new()));

/// Workaround for microsoft/microsoft-ui-xaml#9990 (Seelen UI #2020).
///
/// Since Windows App SDK 1.6, creating a WinUI 3 window (`WinUIDesktopWin32WindowClass`, e.g.
/// WhatsApp) corrupts the z-order of every always-on-top window of any process: they keep
/// `WS_EX_TOPMOST` but end up below normal windows until they are activated again. Per the
/// WinUI team, it comes from WinUI attaching its `DesktopWindowXamlSource` to the host window
/// during `WM_NCCREATE` instead of `WM_CREATE`. The fix is on its way upstream, but each affected
/// app has to ship the updated runtime.
///
/// The z-order only breaks on the creation of a WinUI 3 window, so on each one this re-asserts
/// topmost on all our visible topmost widgets, keeping their relative order. No detection is done:
/// at creation time the WinUI window is still hidden, so a "normal window above a topmost one"
/// check would miss it.
pub fn start_topmost_guard() {
    HookManager::subscribe(|(event, origin)| {
        if event == WindowEvent::Created && origin.class() == WINUI_WINDOW_CLASS {
            restore_broken_topmost();
        }
    });
}

fn restore_broken_topmost() {
    let mut pending: Vec<HWND> = get_app_handle()
        .webview_windows()
        .values()
        .filter_map(|webview| hwnd(webview).ok())
        .filter(|hwnd| {
            let window = Window::from(*hwnd);
            window.is_visible() && window.is_always_on_top()
        })
        .collect();

    if pending.is_empty() {
        return;
    }

    // Single walk of the z-order from top to bottom, until all our topmost widgets are found.
    let mut ordered = Vec::with_capacity(pending.len());
    let mut current = unsafe { GetTopWindow(None) }.ok();
    while let Some(hwnd) = current {
        if hwnd.is_invalid() {
            break;
        }

        if let Some(idx) = pending.iter().position(|w| *w == hwnd) {
            pending.swap_remove(idx);
            ordered.push(hwnd);
            if pending.is_empty() {
                break;
            }
        }

        current = unsafe { GetWindow(hwnd, GW_HWNDNEXT) }.ok();
    }

    log::debug!("WinUI 3 window created, restoring the topmost widgets");
    // bottom to top, so the originally highest one ends on top again
    for hwnd in ordered.into_iter().rev() {
        Window::from(hwnd).set_z_order(ZOrder::TopMost).log_error();
    }
}

/// Borderless fullscreen games (e.g. Rocket League) size their `WS_POPUP` window to the monitor
/// but place it at the origin of the work area, which is displaced by our app bars (toolbar,
/// dock). The window then isn't detected as fullscreen (the toolbar stays over it) and its
/// bottom is off screen.
///
/// Moves such windows to the monitor origin, keeping their size. See
/// [`displaced_borderless_target`] for the (deliberately narrow) conditions.
pub fn start_borderless_fullscreen_guard() {
    HookManager::subscribe(|(event, window)| {
        if matches!(
            event,
            WindowEvent::Shown
                | WindowEvent::Foregrounded
                | WindowEvent::Unminimized
                | WindowEvent::RectChanged
        ) {
            snap_displaced_borderless(&window);
        }
    });
}

fn snap_displaced_borderless(window: &Window) {
    let hwnd = window.hwnd();

    // cheap checks first, this runs for every move/focus of every window
    let styles = WindowsApi::get_styles(hwnd);
    if !is_borderless_popup(styles)
        || !window.is_visible()
        || window.is_minimized()
        || window.is_maximized()
    {
        return;
    }

    let monitor = WindowsApi::monitor_from_window(hwnd);
    let (Ok(rect), Ok(info)) = (
        WindowsApi::get_outer_window_rect(hwnd),
        WindowsApi::monitor_info(monitor),
    ) else {
        return;
    };
    let info = info.monitorInfo;
    let Some((x, y)) = displaced_borderless_target(&rect, styles, &info.rcMonitor, &info.rcWork)
    else {
        return;
    };

    if window.is_cloaked() || window.is_desktop() || window.process().is_seelen() {
        return;
    }

    if !register_snap(hwnd) {
        log::debug!("Borderless window {hwnd:?} keeps moving back, no longer snapping it");
        return;
    }

    log::debug!(
        "Snapping displaced borderless window {hwnd:?} (exe: {}, class: {}) from ({}, {}) to ({x}, {y})",
        window.process().exe_name().unwrap_or_default(),
        window.class(),
        rect.left,
        rect.top,
    );
    let target = RECT {
        left: x,
        top: y,
        right: x + (rect.right - rect.left),
        bottom: y + (rect.bottom - rect.top),
    };
    // keeps size, z-order and activation (SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)
    WindowsApi::move_window(hwnd, &target).log_error();
}

/// Records a snap of the window, returns false if it was already snapped too many times recently.
// shortcut: plain retry cap per window, no backoff; enough to stop an app that fights back
fn register_snap(hwnd: HWND) -> bool {
    let now = Instant::now();
    let addr = hwnd.0 as isize;
    let mut recent = RECENT_SNAPS.lock();
    recent.retain(|(_, at)| now.duration_since(*at) < SNAP_RETRY_WINDOW);
    if recent.iter().filter(|(a, _)| *a == addr).count() >= SNAP_MAX_RETRIES {
        return false;
    }
    recent.push((addr, now));
    true
}

fn is_borderless_popup(styles: WINDOW_STYLE) -> bool {
    styles.contains(WS_POPUP) && styles.0 & (WS_THICKFRAME.0 | WS_CAPTION.0) == 0
}

/// Where to move a window so it covers its monitor, or `None` if it must be left alone.
///
/// Only matches a borderless `WS_POPUP` window sized exactly like its monitor (±1px) and placed
/// at the work area origin while an app bar displaces that origin from the monitor one. All
/// rects are in physical pixels (this process is per-monitor DPI aware).
fn displaced_borderless_target(
    window: &RECT,
    styles: WINDOW_STYLE,
    monitor: &RECT,
    work: &RECT,
) -> Option<(i32, i32)> {
    const TOLERANCE: i32 = 1;
    let near = |a: i32, b: i32| (a - b).abs() <= TOLERANCE;

    let same_size = near(window.right - window.left, monitor.right - monitor.left)
        && near(window.bottom - window.top, monitor.bottom - monitor.top);
    let at_work_origin = near(window.left, work.left) && near(window.top, work.top);
    // an app bar on the left/top reserves space, bottom/right ones keep the origin
    let origin_displaced = work.left != monitor.left || work.top != monitor.top;

    (is_borderless_popup(styles) && same_size && at_work_origin && origin_displaced)
        .then_some((monitor.left, monitor.top))
}

pub fn native_window(webview: &tauri::WebviewWindow) -> Result<Window> {
    Ok(Window::from(hwnd(webview)?))
}

pub fn set_owner<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: tauri::WebviewWindowBuilder<'a, R, M>,
    owner: &Window,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    // SAFETY: HWND in windows 0.61 (tauri) and 0.62 (ours) share the same memory layout
    #[allow(clippy::missing_transmute_annotations)]
    builder.owner_raw(unsafe { std::mem::transmute(owner.handle()) })
}

pub fn disable_system_transitions(webview: &tauri::WebviewWindow) -> Result<()> {
    WindowsApi::set_system_transitions_disabled(hwnd(webview)?, true)
}

pub fn set_position(webview: &tauri::WebviewWindow, rect: &Rect) -> Result<()> {
    let hwnd = hwnd(webview)?;
    let rect = to_win32_rect(rect);

    // pre set position for resize in case of multiples dpi
    WindowsApi::move_window(hwnd, &rect)?;
    WindowsApi::set_position(hwnd, None, &rect, SWP_ASYNCWINDOWPOS)?;
    // ensure child windows are redrawn
    unsafe {
        let _ = RedrawWindow(
            Some(hwnd),
            None,
            None,
            RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN | RDW_FRAME | RDW_ERASE,
        );
    }
    Ok(())
}

pub fn register_app_bar(
    webview: &tauri::WebviewWindow,
    rect: &Rect,
    edge: AppBarEdge,
) -> Result<()> {
    let app_bar = AppBarData::from_handle(hwnd(webview)?)
        .with_rect(to_win32_rect(rect))
        .with_edge(to_native_edge(edge));

    let addr = app_bar.hwnd().0 as isize;
    let mut registered = REGISTERED_BARS.lock();
    if !registered.contains(&addr) {
        if !app_bar.register() {
            return Err("Failed to register App Bar".into());
        }
        registered.push(addr);
    }
    app_bar.set_pos();
    Ok(())
}

pub fn unregister_app_bar(webview: &tauri::WebviewWindow) -> Result<()> {
    let app_bar = AppBarData::from_handle(hwnd(webview)?);
    let addr = app_bar.hwnd().0 as isize;
    let mut registered = REGISTERED_BARS.lock();
    app_bar.remove();
    registered.retain(|x| *x != addr);
    Ok(())
}

/// Makes the webview render 1 CSS px = 1 physical px (`devicePixelRatio` = 1) on every monitor.
///
/// By default WebView2 tracks the monitor DPI itself (`ShouldDetectMonitorScaleChanges`) and
/// updates its `RasterizationScale` asynchronously after the window crosses monitors, so any
/// zoom-based compensation done from the webview races against it (and against `WM_DPICHANGED`
/// not being delivered to hidden windows). Taking ownership of the scale and pinning it to 1.0
/// removes the race entirely: the scale never changes again, whatever monitor the window is on.
pub fn lock_rasterization_scale_to_one(webview: &tauri::WebviewWindow) -> Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller3;
    use windows_core::Interface;

    webview.with_webview(|platform_webview| {
        let controller = platform_webview.controller();
        let result = (|| unsafe {
            // reset any zoom compensation applied before (zoom persists across reloads)
            controller.SetZoomFactor(1.0)?;
            let controller = controller.cast::<ICoreWebView2Controller3>()?;
            controller.SetShouldDetectMonitorScaleChanges(false)?;
            controller.SetRasterizationScale(1.0)
        })();

        if let Err(err) = result {
            log::error!("Failed to lock webview rasterization scale: {err:?}");
        }
    })?;
    Ok(())
}

/// Forces the WebView2 renderer to react as if the OS was under memory pressure,
/// via the same CDP call DevTools issues internally. Unlike `window.gc()`, this
/// actually makes V8/Blink release freed pages back to the OS, because real pressure
/// almost never reaches an individual background widget when the system overall has
/// plenty of RAM free.
pub fn simulate_memory_pressure(webview: &tauri::WebviewWindow) {
    if webview.is_focused().unwrap_or(false) {
        return;
    }

    webview
        .with_webview(|platform_webview| {
            let controller = platform_webview.controller();
            let core_webview = match unsafe { controller.CoreWebView2() } {
                Ok(core_webview) => core_webview,
                Err(err) => {
                    log::warn!("Failed to get ICoreWebView2 for memory pressure simulation: {err}");
                    return;
                }
            };

            // Can't use our own `WindowsString` here: webview2-com pins its own `windows`
            // crate version (0.61) which is semver-incompatible with the one this project
            // depends on directly (0.62.2), so their `PCWSTR` types don't unify. Must go
            // through webview2-com's own string helper, built against its own `windows`.
            let result =
                webview2_com::CallDevToolsProtocolMethodCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler| unsafe {
                        let method = webview2_com::CoTaskMemPWSTR::from(
                            "Memory.simulatePressureNotification",
                        );
                        let params = webview2_com::CoTaskMemPWSTR::from(r#"{"level":"critical"}"#);
                        core_webview
                            .CallDevToolsProtocolMethod(
                                *method.as_ref().as_pcwstr(),
                                *params.as_ref().as_pcwstr(),
                                &handler,
                            )
                            .map_err(webview2_com::Error::WindowsError)
                    }),
                    Box::new(|error_code, _result| error_code),
                );

            if let Err(err) = result {
                log::warn!("Memory.simulatePressureNotification failed: {err:?}");
            }
        })
        .log_error();
}

// SAFETY: HWND in windows 0.61 (tauri) and 0.62 (ours) share the same memory layout
fn hwnd(webview: &tauri::WebviewWindow) -> Result<HWND> {
    Ok(HWND(webview.hwnd()?.0))
}

fn to_native_edge(edge: AppBarEdge) -> slu_utils::windows::AppBarEdge {
    use slu_utils::windows::AppBarEdge as Native;
    match edge {
        AppBarEdge::Left => Native::Left,
        AppBarEdge::Top => Native::Top,
        AppBarEdge::Right => Native::Right,
        AppBarEdge::Bottom => Native::Bottom,
    }
}

fn to_win32_rect(rect: &Rect) -> RECT {
    RECT {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    }
}

#[cfg(test)]
mod tests {
    use windows::Win32::UI::WindowsAndMessaging::{WS_CLIPSIBLINGS, WS_VISIBLE};

    use super::*;

    const BORDERLESS: WINDOW_STYLE = WINDOW_STYLE(WS_POPUP.0 | WS_VISIBLE.0 | WS_CLIPSIBLINGS.0);

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn snaps_borderless_window_at_work_area_origin() {
        let target = displaced_borderless_target(
            &rect(0, 32, 1920, 1112),
            BORDERLESS,
            &rect(0, 0, 1920, 1080),
            &rect(0, 32, 1920, 1080),
        );
        assert_eq!(target, Some((0, 0)));
    }

    #[test]
    fn snaps_on_secondary_monitor_with_negative_coordinates() {
        let target = displaced_borderless_target(
            &rect(-2560, -251, 0, 1309),
            BORDERLESS,
            &rect(-2560, -283, 0, 1277),
            &rect(-2560, -251, 0, 1277),
        );
        assert_eq!(target, Some((-2560, -283)));
    }

    #[test]
    fn ignores_work_area_equal_to_monitor() {
        let monitor = rect(0, 0, 1920, 1080);
        let target =
            displaced_borderless_target(&rect(0, 0, 1920, 1080), BORDERLESS, &monitor, &monitor);
        assert_eq!(target, None);
    }

    #[test]
    fn ignores_bottom_app_bar() {
        // work area keeps the monitor origin, nothing to snap
        let target = displaced_borderless_target(
            &rect(0, 0, 1920, 1080),
            BORDERLESS,
            &rect(0, 0, 1920, 1080),
            &rect(0, 0, 1920, 1048),
        );
        assert_eq!(target, None);
    }

    #[test]
    fn ignores_already_at_monitor_origin() {
        let target = displaced_borderless_target(
            &rect(0, 0, 1920, 1080),
            BORDERLESS,
            &rect(0, 0, 1920, 1080),
            &rect(0, 32, 1920, 1080),
        );
        assert_eq!(target, None);
    }

    #[test]
    fn ignores_windows_not_sized_like_the_monitor() {
        let target = displaced_borderless_target(
            &rect(0, 32, 1920, 1080),
            BORDERLESS,
            &rect(0, 0, 1920, 1080),
            &rect(0, 32, 1920, 1080),
        );
        assert_eq!(target, None);
    }

    #[test]
    fn ignores_windows_with_frame() {
        for style in [WS_THICKFRAME, WS_CAPTION] {
            let target = displaced_borderless_target(
                &rect(0, 32, 1920, 1112),
                WINDOW_STYLE(BORDERLESS.0 | style.0),
                &rect(0, 0, 1920, 1080),
                &rect(0, 32, 1920, 1080),
            );
            assert_eq!(target, None);
        }
    }

    #[test]
    fn ignores_non_popup_windows() {
        let target = displaced_borderless_target(
            &rect(0, 32, 1920, 1112),
            WINDOW_STYLE(WS_VISIBLE.0),
            &rect(0, 0, 1920, 1080),
            &rect(0, 32, 1920, 1080),
        );
        assert_eq!(target, None);
    }
}
