extends Node2D
var position_x = 120.0
var elapsed = 0.0
var checked = false
var captured = false
var shift_edges = []
var side_edges = []
var back_mask = false
var clicks = 0
var keys = 0
var marker = Vector2(450, 270)
func _process(delta):
    elapsed += delta
    if not checked and OS.get_environment("CADRE_GODOT_PROBE_INPUT") == "1" and ((elapsed > 8 and captured and Input.mouse_mode == Input.MOUSE_MODE_VISIBLE) or elapsed > 20):
        checked = true
        var passed = keys >= 3 and clicks >= 1 and position_x > 220 and not Input.is_physical_key_pressed(KEY_RIGHT) and captured and Input.mouse_mode == Input.MOUSE_MODE_VISIBLE
        var input_edges_ok = shift_edges == [[1, true], [2, true], [1, false], [2, false]] and side_edges == [[8, true], [8, false], [9, true], [9, false]] and back_mask
        print("EVIDENCE_INPUT_EDGES ", "PASS" if input_edges_ok else "FAIL", " shift=",shift_edges," side=",side_edges," back_mask=",back_mask)
        passed = passed and input_edges_ok
        var evidence = FileAccess.open("res://native-evidence.json", FileAccess.WRITE)
        if evidence:
            evidence.store_string(JSON.stringify({"passed": passed, "keys": keys, "clicks": clicks, "shift_edges": shift_edges, "side_edges": side_edges, "back_mask": back_mask, "right_held": Input.is_physical_key_pressed(KEY_RIGHT), "captured": captured, "mouse_mode": Input.mouse_mode}))
        print("EVIDENCE_AUTOMATED_INPUT ", "PASS" if passed else "FAIL", " keys=",keys," clicks=",clicks," square_x=",position_x," right_held=",Input.is_physical_key_pressed(KEY_RIGHT), " captured=",captured," mouse_mode=",Input.mouse_mode)
    if Input.is_physical_key_pressed(KEY_RIGHT): position_x += 220 * delta
    if Input.is_physical_key_pressed(KEY_LEFT): position_x -= 220 * delta
    queue_redraw()
func _input(event):
    if event is InputEventKey and event.physical_keycode == KEY_SHIFT:
        shift_edges.append([event.location, event.pressed])
    if event is InputEventMouseButton and event.button_index in [MOUSE_BUTTON_XBUTTON1, MOUSE_BUTTON_XBUTTON2]:
        side_edges.append([event.button_index, event.pressed])
        if event.button_index == MOUSE_BUTTON_XBUTTON1 and event.pressed:
            back_mask = (event.button_mask & (1 << (MOUSE_BUTTON_XBUTTON1 - 1))) != 0
    if event is InputEventKey and event.pressed and not event.echo:
        keys += 1
        if event.physical_keycode == KEY_C:
            captured = true
            Input.mouse_mode = Input.MOUSE_MODE_CAPTURED
        print("EVIDENCE_KEY ",event.as_text()," keys=",keys)
    if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and event.pressed:
        clicks += 1
        marker = event.position
        print("EVIDENCE_CLICK ", marker," clicks=",clicks)
        print("EVIDENCE_POINTER_TRANSFORM viewport=",event.position," screen=",get_viewport().get_screen_transform()*event.position," final=",get_viewport().get_final_transform()*event.position," window_size=",DisplayServer.window_get_size())
func _draw():
    draw_rect(Rect2(0,0,1800,1000),Color("152239"))
    draw_string(ThemeDB.fallback_font,Vector2(32,64),"Official Godot 4.7 inside a Tauri NSView",HORIZONTAL_ALIGNMENT_LEFT,-1,28,Color.WHITE)
    draw_string(ThemeDB.fallback_font,Vector2(32,110),"Arrow keys move the square. Click to place the green marker.",HORIZONTAL_ALIGNMENT_LEFT,-1,20,Color("b3c4da"))
    draw_rect(Rect2(position_x,190,72,72),Color("54bcff"))
    draw_circle(marker,22,Color("71ebaa"))
    draw_string(ThemeDB.fallback_font,Vector2(32,420),"Keyboard events: %d   Mouse clicks: %d" % [keys,clicks],HORIZONTAL_ALIGNMENT_LEFT,-1,24,Color.WHITE)
