#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#include <stdint.h>

// Godot 4.7's macOS embedded display shares a CAContext, rather than an NSWindow.
// CALayerHost is QuartzCore SPI, also used by Godot's own Game view. Keep this
// desktop-only and check class availability before constructing a host.
@interface CALayerHost : CALayer
@property uint32_t contextId;
@end

typedef void (*CadreGodotCallback)(void *, int, const uint8_t *, size_t, double, double);
static const uint32_t Special = 1 << 22;
#ifdef CADRE_GODOT_EMBED_PROBE
extern void cadre_godot_probe_begin(void *viewPtr);
#endif

static uint8_t modifiers(NSEvent *event) {
    NSEventModifierFlags f = event.modifierFlags;
    return ((f & NSEventModifierFlagShift) ? 1 : 0)
        | ((f & NSEventModifierFlagControl) ? 2 : 0)
        | ((f & NSEventModifierFlagOption) ? 4 : 0)
        | ((f & NSEventModifierFlagCommand) ? 8 : 0);
}
static void put32(uint8_t *out, uint32_t value) { memcpy(out, &value, 4); }
static void putFloat(uint8_t *out, float value) { memcpy(out, &value, 4); }
static uint32_t physicalKey(unsigned short code) {
    // macOS virtual key codes are physical ANSI positions, not text characters.
    switch (code) {
        case 0: return 'A'; case 1:return 'S'; case 2:return 'D'; case 3:return 'F';
        case 4:return 'H'; case 5:return 'G'; case 6:return 'Z'; case 7:return 'X';
        case 8:return 'C'; case 9:return 'V'; case 11:return 'B'; case 12:return 'Q';
        case 13:return 'W'; case 14:return 'E'; case 15:return 'R'; case 16:return 'Y';
        case 17:return 'T'; case 18:return '1'; case 19:return '2'; case 20:return '3';
        case 21:return '4'; case 22:return '6'; case 23:return '5'; case 24:return '=';
        case 25:return '9'; case 26:return '7'; case 27:return '-'; case 28:return '8';
        case 29:return '0'; case 30:return ']'; case 31:return 'O'; case 32:return 'U';
        case 33:return '['; case 34:return 'I'; case 35:return 'P'; case 37:return 'L';
        case 38:return 'J'; case 39:return '\''; case 40:return 'K'; case 41:return ';';
        case 42:return '\\'; case 43:return ','; case 44:return '/'; case 45:return 'N';
        case 46:return 'M'; case 47:return '.'; case 49:return ' '; case 50:return '`';
        case 36:return Special|5; case 48:return Special|2; case 51:return Special|4;
        case 53:return Special|1; case 55:case 54:return Special|0x17;
        case 56:case 60:return Special|0x15; case 59:case 62:return Special|0x16;
        case 58:case 61:return Special|0x18; case 57:return Special|0x19;
        case 123:return Special|0x0f; case 126:return Special|0x10;
        case 124:return Special|0x11; case 125:return Special|0x12;
        case 115:return Special|0x0d; case 119:return Special|0x0e;
        case 116:return Special|0x13; case 121:return Special|0x14;
        case 117:return Special|8; case 114:return Special|7;
        case 122:return Special|0x1c; case 120:return Special|0x1d;
        case 99:return Special|0x1e; case 118:return Special|0x1f;
        case 96:return Special|0x20; case 97:return Special|0x21;
        case 98:return Special|0x22; case 100:return Special|0x23;
        case 101:return Special|0x24; case 109:return Special|0x25;
        case 103:return Special|0x26; case 111:return Special|0x27;
        case 65:return Special|0x84; case 67:return Special|0x81;
        case 69:return Special|0x85; case 75:return Special|0x82;
        case 76:return Special|6; case 78:return Special|0x83;
        case 82:return Special|0x86; case 83:return Special|0x87;
        case 84:return Special|0x88; case 85:return Special|0x89;
        case 86:return Special|0x8a; case 87:return Special|0x8b;
        case 88:return Special|0x8c; case 89:return Special|0x8d;
        case 91:return Special|0x8e; case 92:return Special|0x8f;
        default: return 0;
    }
}

@interface CadreGodotView : NSView
@property CadreGodotCallback callback;
@property void *user;
@property CALayerHost *host;
@property NSTrackingArea *tracking;
@property int mouseMode;
@property int appliedMouseMode;
@property BOOL cursorHidden;
@property BOOL gameFocused;
@property NSCursor *gameCursor;
@property(weak) NSResponder *previousResponder;
@property(weak) NSView *webview;
#ifdef CADRE_GODOT_EMBED_PROBE
@property BOOL probeStarted;
#endif
- (void)sendKind:(int)kind bytes:(const uint8_t *)bytes length:(size_t)length a:(double)a b:(double)b;
- (void)displayState;
- (void)setGameMouseMode:(int)mode;
- (void)applyMouseMode:(int)mode;
- (void)releaseFocus;
- (void)deactivate;
- (void)warpMouse:(NSPoint)point;
@end

@implementation CadreGodotView
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (BOOL)isFlipped { return NO; }
- (void)sendKind:(int)kind bytes:(const uint8_t *)bytes length:(size_t)length a:(double)a b:(double)b {
    if (self.callback) self.callback(self.user, kind, bytes, length, a, b);
}
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.tracking) [self removeTrackingArea:self.tracking];
    self.tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseEnteredAndExited|NSTrackingMouseMoved|NSTrackingActiveInKeyWindow|NSTrackingInVisibleRect
        owner:self userInfo:nil];
    [self addTrackingArea:self.tracking];
}
- (void)displayState {
    if (!self.window || self.hidden || self.bounds.size.width <= 0 || self.bounds.size.height <= 0) return;
    float scale = 1;
    for (NSScreen *s in NSScreen.screens) scale = MAX(scale, s.backingScaleFactor);
    float windowScale = self.window.backingScaleFactor;
    uint32_t display = [self.window.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
    uint8_t state[32] = {0};
    putFloat(state,scale); putFloat(state+4,96); putFloat(state+8,windowScale); put32(state+12,display);
    double edr = 1;
    memcpy(state+16,&edr,8); memcpy(state+24,&edr,8);
    [self sendKind:3 bytes:state length:32 a:0 b:0];
    [self sendKind:4 bytes:NULL length:0 a:MAX(1,self.bounds.size.width*scale) b:MAX(1,self.bounds.size.height*scale)];
}
- (void)viewDidChangeBackingProperties { [super viewDidChangeBackingProperties]; [self displayState]; }
- (void)setFrameSize:(NSSize)size {
    [super setFrameSize:size];
    [CATransaction begin]; [CATransaction setDisableActions:YES];
    self.host.position = CGPointMake(0,size.height);
    [CATransaction commit];
    [self displayState];
}
- (BOOL)becomeFirstResponder {
    if (self.hidden || !self.window.isKeyWindow) return NO;
    self.gameFocused=YES;
    [self sendKind:1 bytes:NULL length:0 a:2 b:0];
    [self sendKind:2 bytes:NULL length:0 a:2016 b:0];
    [self applyMouseMode:self.mouseMode];
    return YES;
}
- (BOOL)resignFirstResponder {
    [self deactivate];
    return YES;
}
- (void)deactivate {
    // Godot releases all held input on MOUSE_EXIT, including keys held when the
    // app loses focus without receiving a corresponding native key-up event.
    [self sendKind:1 bytes:NULL length:0 a:1 b:0];
    if (self.gameFocused) {
        [self sendKind:1 bytes:NULL length:0 a:3 b:0];
        [self sendKind:2 bytes:NULL length:0 a:2017 b:0];
        self.gameFocused=NO;
    }
    [self applyMouseMode:0];
    [NSCursor.arrowCursor set];
}
- (void)releaseFocus {
    [self deactivate];
    if (self.window.firstResponder == self) [self.window makeFirstResponder:self.previousResponder];
}
- (void)windowLostFocus:(NSNotification *)notification { [self deactivate]; }
- (void)windowGainedFocus:(NSNotification *)notification {
    if (!self.hidden && self.window.firstResponder==self && !self.gameFocused) [self becomeFirstResponder];
}
- (void)mouseEntered:(NSEvent *)event {
    [self.gameCursor set];
    if (self.gameFocused && !self.hidden) [self applyMouseMode:self.mouseMode];
    [self sendKind:1 bytes:NULL length:0 a:0 b:0];
}
- (void)mouseExited:(NSEvent *)event {
    if ((self.appliedMouseMode==3 || self.appliedMouseMode==4) && self.gameFocused && !self.hidden) {
        // A boundary crossing can arrive before mouseMoved. Restore a visible
        // cursor until the warp re-enters this view; keep held game input intact.
        [self applyMouseMode:0];
        NSPoint point=[self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil];
        [self warpMouse:NSMakePoint(point.x,self.bounds.size.height-point.y)];
        return;
    }
    // Hidden (unconfined) mouse mode must not hide the workbench cursor.
    if (self.appliedMouseMode==1) [self applyMouseMode:0];
    [NSCursor.arrowCursor set]; [self sendKind:1 bytes:NULL length:0 a:1 b:0];
}
- (void)resetCursorRects { [self addCursorRect:self.bounds cursor:self.gameCursor ?: NSCursor.arrowCursor]; }
- (void)key:(NSEvent *)event pressed:(BOOL)pressed {
    if (pressed && event.keyCode == 53 && (event.modifierFlags & NSEventModifierFlagOption)) {
        [self setGameMouseMode:0]; [self releaseFocus]; [self sendKind:5 bytes:NULL length:0 a:0 b:0]; return;
    }
    uint8_t data[19] = {0};
    BOOL keyEvent = event.type==NSEventTypeKeyDown || event.type==NSEventTypeKeyUp;
    data[1] = modifiers(event) | (pressed ? 32:0) | (keyEvent && event.isARepeat ? 16:0);
    uint32_t physical = physicalKey(event.keyCode), logical = physical, unicode = 0;
    NSString *text = keyEvent ? event.characters : @"";
    NSString *unmodified = keyEvent ? event.charactersIgnoringModifiers.uppercaseString : @"";
    if (text.length) {
        unicode = [text characterAtIndex:0];
        if (CFStringIsSurrogateHighCharacter(unicode) && text.length>1 && CFStringIsSurrogateLowCharacter([text characterAtIndex:1])) {
            unicode=CFStringGetLongCharacterForSurrogatePair(unicode,[text characterAtIndex:1]);
        } else if (CFStringIsSurrogateHighCharacter(unicode) || CFStringIsSurrogateLowCharacter(unicode)) unicode=0;
    }
    if (!(physical & Special) && unmodified.length) logical = [unmodified characterAtIndex:0];
    put32(data+2,logical); put32(data+6,physical); put32(data+10,logical); put32(data+14,unicode);
    if (event.keyCode==54 || event.keyCode==60 || event.keyCode==61 || event.keyCode==62) data[18]=2;
    if (event.keyCode==55 || event.keyCode==56 || event.keyCode==58 || event.keyCode==59) data[18]=1;
    [self sendKind:0 bytes:data length:sizeof(data) a:0 b:0];
}
- (void)keyDown:(NSEvent *)event { [self key:event pressed:YES]; }
- (void)keyUp:(NSEvent *)event { [self key:event pressed:NO]; }
- (void)flagsChanged:(NSEvent *)event {
    // Aggregate Shift/Control/etc remains set when its opposite-side key is
    // still held. AppKit's device bits describe this physical key's edge.
    NSEventModifierFlags flag;
    switch (event.keyCode) {
        case 56:flag=NX_DEVICELSHIFTKEYMASK;break;case 60:flag=NX_DEVICERSHIFTKEYMASK;break;
        case 59:flag=NX_DEVICELCTLKEYMASK;break;case 62:flag=NX_DEVICERCTLKEYMASK;break;
        case 55:flag=NX_DEVICELCMDKEYMASK;break;case 54:flag=NX_DEVICERCMDKEYMASK;break;
        case 58:flag=NX_DEVICELALTKEYMASK;break;case 61:flag=NX_DEVICERALTKEYMASK;break;
        case 57:flag=NSEventModifierFlagCapsLock;break;
        default:return;
    }
    [self key:event pressed:(event.modifierFlags & flag)!=0];
}
- (uint8_t)buttonMask {
    NSUInteger p = NSEvent.pressedMouseButtons;
    // Godot 4.7's embedded wire mask is u8: Back fits bit 7; Forward's bit 8
    // cannot fit, although its explicit button 9 down/up events are supported.
    return (p&1) | ((p&2)?2:0) | ((p&4)?4:0) | ((p&8)?128:0);
}
- (NSPoint)gamePosition:(NSEvent *)event {
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    return NSMakePoint(p.x,self.bounds.size.height-p.y);
}
- (void)button:(NSEvent *)event index:(uint8_t)index pressed:(BOOL)pressed {
    if (pressed && self.window.firstResponder!=self) {
        self.previousResponder=self.window.firstResponder;
        [self.window makeFirstResponder:self];
    }
    NSPoint p = [self gamePosition:event];
    uint8_t data[12] = {1,modifiers(event)|(pressed?32:0)|(index<=3 && event.clickCount==2?64:0),index};
    putFloat(data+3,p.x); putFloat(data+7,p.y); data[11]=[self buttonMask];
    if (index<=3 || index==8) {
        uint8_t bit=1u<<(index-1);
        data[11]=pressed ? data[11]|bit : data[11]&~bit;
    }
    [self sendKind:0 bytes:data length:sizeof(data) a:0 b:0];
}
- (void)mouseDown:(NSEvent *)e {[self button:e index:1 pressed:YES];}
- (void)mouseUp:(NSEvent *)e {[self button:e index:1 pressed:NO];}
- (void)rightMouseDown:(NSEvent *)e {[self button:e index:2 pressed:YES];}
- (void)rightMouseUp:(NSEvent *)e {[self button:e index:2 pressed:NO];}
- (void)otherMouseDown:(NSEvent *)e {
    if (e.buttonNumber>=2 && e.buttonNumber<=4) [self button:e index:e.buttonNumber==2?3:e.buttonNumber+5 pressed:YES];
}
- (void)otherMouseUp:(NSEvent *)e {
    if (e.buttonNumber>=2 && e.buttonNumber<=4) [self button:e index:e.buttonNumber==2?3:e.buttonNumber+5 pressed:NO];
}
- (void)mouseMoved:(NSEvent *)event {
    NSPoint p = [self gamePosition:event];
    if (self.appliedMouseMode==2) p=NSMakePoint(self.bounds.size.width/2,self.bounds.size.height/2);
    if (self.appliedMouseMode==3 || self.appliedMouseMode==4) {
        NSPoint confined=NSMakePoint(MAX(0,MIN(p.x,self.bounds.size.width-1)),MAX(0,MIN(p.y,self.bounds.size.height-1)));
        if (!NSEqualPoints(p,confined)) [self warpMouse:confined];
        p=confined;
    }
    uint8_t data[31] = {2,modifiers(event)};
    putFloat(data+2,p.x);putFloat(data+6,p.y);putFloat(data+10,event.pressure);
    putFloat(data+22,event.deltaX);putFloat(data+26,event.deltaY);data[30]=[self buttonMask];
    [self sendKind:0 bytes:data length:sizeof(data) a:0 b:0];
}
- (void)mouseDragged:(NSEvent *)e {[self mouseMoved:e];}
- (void)rightMouseDragged:(NSEvent *)e {[self mouseMoved:e];}
- (void)otherMouseDragged:(NSEvent *)e {[self mouseMoved:e];}
- (void)scrollWheel:(NSEvent *)e {
    if (e.scrollingDeltaY!=0) {uint8_t button=e.scrollingDeltaY>0?4:5;[self button:e index:button pressed:YES];[self button:e index:button pressed:NO];}
    if (e.scrollingDeltaX!=0) {uint8_t button=e.scrollingDeltaX>0?6:7;[self button:e index:button pressed:YES];[self button:e index:button pressed:NO];}
}
- (void)setGameMouseMode:(int)mode {
    self.mouseMode=mode;
    [self applyMouseMode:self.gameFocused && !self.hidden ? mode : 0];
}
- (void)applyMouseMode:(int)mode {
    if (mode==1 && !NSPointInRect([self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil],self.bounds)) mode=0;
    if (mode!=self.appliedMouseMode) {
        if (mode==2) [self warpMouse:NSMakePoint(self.bounds.size.width/2,self.bounds.size.height/2)];
        else if (mode==3 || mode==4) {
            NSPoint point=[self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil];
            [self warpMouse:NSMakePoint(point.x,self.bounds.size.height-point.y)];
        }
    }
    BOOL hidden = mode==1 || mode==2 || mode==4;
    if (hidden != self.cursorHidden) {
        if (hidden) [NSCursor hide]; else [NSCursor unhide];
        self.cursorHidden=hidden;
    }
    if ((self.appliedMouseMode==2)!=(mode==2)) CGAssociateMouseAndMouseCursorPosition(mode!=2);
    self.appliedMouseMode=mode;
}
- (void)warpMouse:(NSPoint)point {
    if (!self.gameFocused || self.hidden) return;
    NSPoint local=NSMakePoint(MAX(0,MIN(point.x,self.bounds.size.width-1)),self.bounds.size.height-MAX(0,MIN(point.y,self.bounds.size.height-1)));
    NSPoint screen=[self.window convertPointToScreen:[self convertPoint:local toView:nil]];
    CGWarpMouseCursorPosition(CGPointMake(screen.x,NSScreen.screens.firstObject.frame.size.height-screen.y));
}
@end

static NSView *findWebView(NSView *view) {
    if ([view isKindOfClass:NSClassFromString(@"WKWebView")]) return view;
    for (NSView *child in view.subviews) {NSView *found=findWebView(child);if(found)return found;}
    return nil;
}
void *cadre_godot_view_create(void *windowPtr, CadreGodotCallback callback, void *user) {
    if (![NSThread isMainThread] || !NSClassFromString(@"CALayerHost")) return NULL;
    NSWindow *window = (__bridge NSWindow *)windowPtr;
    NSView *webview=findWebView(window.contentView);
    if (!webview) return NULL;
    CadreGodotView *view = [[CadreGodotView alloc] initWithFrame:NSMakeRect(0,0,1,1)];
    view.hidden=YES;
    view.webview=webview;
    view.gameCursor=NSCursor.arrowCursor;
    view.previousResponder=window.firstResponder;
    view.wantsLayer=YES;
    view.layer.backgroundColor = NSColor.blackColor.CGColor;
    view.layer.masksToBounds=YES;
    view.host=[NSClassFromString(@"CALayerHost") new];
    [view.layer addSublayer:view.host];
    view.callback=callback; view.user=user;
    [window.contentView addSubview:view positioned:NSWindowAbove relativeTo:nil];
    [NSNotificationCenter.defaultCenter addObserver:view selector:@selector(windowLostFocus:) name:NSWindowDidResignKeyNotification object:window];
    [NSNotificationCenter.defaultCenter addObserver:view selector:@selector(windowGainedFocus:) name:NSWindowDidBecomeKeyNotification object:window];
    window.acceptsMouseMovedEvents=YES;
    return (__bridge_retained void *)view;
}
void cadre_godot_view_context(void *ptr,uint32_t context) {
    CadreGodotView *view=(__bridge CadreGodotView *)ptr;
    view.host.contextId=context;
    [view displayState];
#ifdef CADRE_GODOT_EMBED_PROBE
    if (!view.probeStarted && [NSProcessInfo.processInfo.environment[@"CADRE_GODOT_PROBE_INPUT"] isEqualToString:@"1"]) {
        view.probeStarted=YES;
        cadre_godot_probe_begin((__bridge void *)view);
    }
#endif
}
void cadre_godot_view_rect(void *ptr,double x,double y,double width,double height,bool visible) {
    CadreGodotView *view=(__bridge CadreGodotView *)ptr;
    if (!visible || !view.webview || width<=0 || height<=0) {
        if (!view.hidden) [view releaseFocus];
        view.hidden=YES;
        return;
    }
    view.hidden=NO;
    // CSS coordinates start at WKWebView's top-left. Its origin can be below
    // the content view's titlebar area; convert through the actual AppKit tree.
    NSView *webview=view.webview;
    NSEdgeInsets insets=webview.safeAreaInsets;
    // Wry's full-size content view includes the native titlebar, while WebKit's
    // CSS viewport starts below its safe-area inset.
    NSRect rect=NSMakeRect(x+insets.left,webview.isFlipped?y+insets.top:webview.bounds.size.height-insets.top-y-height,width,height);
    NSRect clipped=NSIntersectionRect([webview convertRect:rect toView:view.superview],view.superview.bounds);
    if (NSIsEmptyRect(clipped)) { [view releaseFocus];view.hidden=YES;return; }
    view.frame=clipped;
    [view displayState];
}
void cadre_godot_view_focus(void *ptr) {
    CadreGodotView *view=(__bridge CadreGodotView *)ptr;
    if (!view.hidden && view.window.firstResponder!=view) {
        view.previousResponder=view.window.firstResponder;
        [view.window makeFirstResponder:view];
    }
}
void cadre_godot_view_mouse(void *ptr,int mode) {
    [(__bridge CadreGodotView *)ptr setGameMouseMode:mode];
}
void cadre_godot_view_cursor(void *ptr,int shape) {
    CadreGodotView *view=(__bridge CadreGodotView *)ptr;
    NSCursor *cursor;
    switch (shape) {
        case 1:cursor=NSCursor.IBeamCursor;break;
        case 2:cursor=NSCursor.pointingHandCursor;break;
        case 3:case 11:case 12:case 13:cursor=NSCursor.crosshairCursor;break;
        case 6:cursor=NSCursor.closedHandCursor;break;
        case 7:cursor=NSCursor.dragCopyCursor;break;
        case 8:cursor=NSCursor.operationNotAllowedCursor;break;
        case 9:case 14:cursor=NSCursor.resizeUpDownCursor;break;
        case 10:case 15:cursor=NSCursor.resizeLeftRightCursor;break;
        default:cursor=NSCursor.arrowCursor;break;
    }
    view.gameCursor=cursor;
    [view.window invalidateCursorRectsForView:view];
    if (view.gameFocused && !view.hidden && (view.appliedMouseMode==2 ||
        NSPointInRect([view convertPoint:view.window.mouseLocationOutsideOfEventStream fromView:nil],view.bounds))) [cursor set];
}
void cadre_godot_view_warp(void *ptr,double x,double y) {
    [(__bridge CadreGodotView *)ptr warpMouse:NSMakePoint(x,y)];
}
void cadre_godot_view_destroy(void *ptr) {
    CadreGodotView *view=(__bridge_transfer CadreGodotView *)ptr;
    [view releaseFocus];
    [NSNotificationCenter.defaultCenter removeObserver:view];
    view.callback=NULL;
    [view removeFromSuperview];
}
