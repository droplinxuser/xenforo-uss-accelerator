<?php

namespace USS\Accelerator\XF\Service\Post;

/**
 * Upgrade shim (1.2.7): 1.1.x registered its class extension under this name; 1.2.0 renamed the class to
 * MoverService.  Between uploading the new files and running the upgrade, the cached extension map still
 * names this class, and a missing class would make every move throw (XF\Extension::extendClass).  It adds
 * nothing; the upgrade replaces the map entry.  Safe to remove a few releases on.
 */
class Mover extends XFCP_Mover
{
}
