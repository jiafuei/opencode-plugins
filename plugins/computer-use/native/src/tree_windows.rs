use crate::tree::Node;
use std::error::Error;
use uiautomation::core::UICacheRequest;
use uiautomation::patterns::{UIInvokePattern, UITextPattern, UIValuePattern};
use uiautomation::types::{ControlType, Handle, Point, TreeScope, UIProperty};
use uiautomation::{UIAutomation, UIElement};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE};

pub type Element = UIElement;

pub struct Backend {
    automation: UIAutomation,
    /// Fetches the whole control-view subtree with the properties we render in one cross-process call.
    request: UICacheRequest,
}

impl Backend {
    pub fn new() -> Result<Self, Box<dyn Error>> {
        let automation = UIAutomation::new()?;
        let request = automation.create_cache_request()?;
        for property in [
            UIProperty::Name,
            UIProperty::ControlType,
            UIProperty::BoundingRectangle,
            UIProperty::IsOffscreen,
            UIProperty::IsEnabled,
            UIProperty::HasKeyboardFocus,
            UIProperty::ValueValue,
            UIProperty::IsTogglePatternAvailable,
            UIProperty::IsExpandCollapsePatternAvailable,
            UIProperty::IsSelectionItemPatternAvailable,
            UIProperty::IsTextPatternAvailable,
            UIProperty::ToggleToggleState,
            UIProperty::SelectionItemIsSelected,
            UIProperty::ExpandCollapseExpandCollapseState,
        ] {
            request.add_property(property)?;
        }
        request.set_tree_scope(TreeScope::Subtree)?;
        Ok(Self { automation, request })
    }

    /// The window, or else the foreground window plus the top-level window holding keyboard focus when that is a
    /// separate popup such as an open menu.
    pub fn snapshot(&self, window: Option<&xcap::Window>) -> Result<Vec<Node>, Box<dyn Error>> {
        if let Some(window) = window {
            let element = self.automation.element_from_handle_build_cache(Handle::from(hwnd(window)?), &self.request)?;
            return Ok(vec![node(&element, &self.request)]);
        }
        let handle = Handle::from(unsafe { GetForegroundWindow() });
        let foreground = self.automation.element_from_handle_build_cache(handle, &self.request)?;
        let mut roots = vec![node(&foreground, &self.request)];
        let root = self.automation.get_root_element()?;
        let walker = self.automation.get_control_view_walker()?;
        if let Ok(mut top) = self.automation.get_focused_element() {
            while let Ok(parent) = walker.get_parent(&top) {
                if self.automation.compare_elements(&parent, &root)? {
                    break;
                }
                top = parent;
            }
            if !self.automation.compare_elements(&top, &foreground)? && !self.automation.compare_elements(&top, &root)? {
                roots.push(node(&top.build_updated_cache(&self.request)?, &self.request));
            }
        }
        Ok(roots)
    }

    /// Current `[x, y, width, height]` in physical pixels (the helper is per-monitor DPI aware).
    pub fn bounds(&self, element: &Element) -> Result<[f64; 4], Box<dyn Error>> {
        let rect = element.get_bounding_rectangle()?;
        Ok([rect.get_left() as f64, rect.get_top() as f64, rect.get_width() as f64, rect.get_height() as f64])
    }

    pub fn same(&self, a: &Element, b: &Element) -> bool {
        self.automation.compare_elements(a, b).unwrap_or(false)
    }

    /// A label or icon inside a button can be the deepest hit.
    pub fn hits(&self, target: &Element, x: i32, y: i32) -> Result<bool, Box<dyn Error>> {
        let walker = self.automation.get_raw_view_walker()?;
        let mut hit = self.automation.element_from_point(Point::new(x, y)).ok();
        while let Some(element) = hit {
            if self.same(&element, target) {
                return Ok(true);
            }
            hit = walker.get_parent(&element).ok();
        }
        Ok(false)
    }

    /// Full text: the whole Text-pattern document (terminal and editor buffers, browser documents) when supported,
    /// otherwise the name and value.
    pub fn text(&self, element: &Element) -> Result<String, Box<dyn Error>> {
        let name = element.get_name()?;
        if let Ok(pattern) = element.get_pattern::<UITextPattern>() {
            return Ok(pattern.get_document_range()?.get_text(-1)?);
        }
        let value = element.get_pattern::<UIValuePattern>().and_then(|p| p.get_value()).unwrap_or_default();
        Ok([name, value].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n"))
    }

    /// Control type and name of the element with keyboard focus. UI Automation tracks it system-wide, so the front
    /// window isn't needed.
    pub fn focused(&self, _front: Option<&xcap::Window>) -> Option<(String, String)> {
        let element = self.automation.get_focused_element().ok()?;
        Some((format!("{:?}", element.get_control_type().ok()?), element.get_name().unwrap_or_default()))
    }

    /// Activate a control without raising its window or moving the pointer.
    pub fn invoke(&self, element: &Element) -> Result<(), Box<dyn Error>> {
        let pattern = element.get_pattern::<UIInvokePattern>().map_err(|error| format!("InvokePattern unavailable: {error}"))?;
        Ok(pattern.invoke()?)
    }

    /// Give the element keyboard focus.
    pub fn focus(&self, element: &Element) -> Result<(), Box<dyn Error>> {
        Ok(element.set_focus()?)
    }

    /// Restore the window if minimized and make it the foreground window. The caller has just tapped Alt, which lifts
    /// Windows' foreground lock for this process.
    pub fn raise(&self, window: &xcap::Window) -> Result<(), Box<dyn Error>> {
        let hwnd = hwnd(window)?;
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            // The return value, not GetForegroundWindow: that is briefly NULL while activation switches over.
            if !SetForegroundWindow(hwnd).as_bool() {
                return Err("Windows refused to bring the window to the front; click it or its taskbar button instead".into());
            }
        }
        Ok(())
    }
}

/// xcap's window id is the HWND.
fn hwnd(window: &xcap::Window) -> Result<HWND, Box<dyn Error>> {
    Ok(HWND(window.id()? as usize as *mut std::ffi::c_void))
}

fn node(element: &UIElement, request: &UICacheRequest) -> Node {
    let control = element.get_cached_control_type().ok();
    let rect = element.get_cached_bounding_rectangle().unwrap_or_default();
    let property = |id: UIProperty| element.get_cached_property_value(id).ok();
    let flag = |id| property(id).and_then(|v| TryInto::<bool>::try_into(&v).ok()) == Some(true);
    let number = |id| property(id).and_then(|v| TryInto::<i32>::try_into(&v).ok());
    let mut states = Vec::new();
    if !element.is_cached_enabled().unwrap_or(true) {
        states.push("disabled");
    }
    if element.has_cached_keyboard_focus().unwrap_or(false) {
        states.push("focused");
    }
    // Pattern properties of elements without the pattern hold a "not supported" sentinel, so check availability first.
    if flag(UIProperty::IsSelectionItemPatternAvailable) && flag(UIProperty::SelectionItemIsSelected) {
        states.push("selected");
    }
    if flag(UIProperty::IsTextPatternAvailable) {
        states.push("text");
    }
    if flag(UIProperty::IsTogglePatternAvailable) {
        match number(UIProperty::ToggleToggleState) {
            Some(0) => states.push("unchecked"),
            Some(1) => states.push("checked"),
            Some(2) => states.push("mixed"),
            _ => {}
        }
    }
    if flag(UIProperty::IsExpandCollapsePatternAvailable) {
        match number(UIProperty::ExpandCollapseExpandCollapseState) {
            Some(0) => states.push("collapsed"),
            Some(1) => states.push("expanded"),
            _ => {}
        }
    }
    Node {
        element: element.clone(),
        role: control.map(|c| format!("{c:?}")).unwrap_or_else(|| "Unknown".into()),
        name: element.get_cached_name().unwrap_or_default(),
        value: property(UIProperty::ValueValue).and_then(|v| v.get_string().ok()).filter(|v| !v.is_empty()),
        rect: [rect.get_left() as f64, rect.get_top() as f64, rect.get_width() as f64, rect.get_height() as f64],
        states,
        hidden: element.is_cached_offscreen().unwrap_or(false),
        structural: matches!(control, Some(ControlType::Pane | ControlType::Group | ControlType::Custom)),
        children: children(element, control, request).iter().map(|child| node(child, request)).collect(),
    }
}

/// A leaf's cached child array is empty or null; both mean no children. Browser documents are separate providers the
/// window's cached subtree stops at, so their content is fetched with a second cached request rooted at the document.
fn children(element: &UIElement, control: Option<ControlType>, request: &UICacheRequest) -> Vec<UIElement> {
    let cached = element.get_cached_children().unwrap_or_default();
    if !cached.is_empty() || control != Some(ControlType::Document) {
        return cached;
    }
    element.build_updated_cache(request).and_then(|document| document.get_cached_children()).unwrap_or_default()
}
